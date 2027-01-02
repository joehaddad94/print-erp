import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { weightedAverage } from "@/lib/cost";
import type * as schema from "@/db/schema";
import { adjustments, expenses, machines, orderItems, stockMovements } from "@/db/schema";

type Db = PostgresJsDatabase<typeof schema>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type NewMovement = typeof stockMovements.$inferInsert;

/** On hand right now for one item (sum of non-deleted movements). */
export async function onHand(tx: Db | Tx, stockItemId: number): Promise<number> {
  const [row] = await tx
    .select({ q: sql<string>`coalesce(sum(${stockMovements.amount}), 0)` })
    .from(stockMovements)
    .where(and(eq(stockMovements.stockItemId, stockItemId), isNull(stockMovements.deletedAt)));
  return Number(row!.q);
}

/** Latest weighted average for an item, or null if it never had a costed stock-in. */
export async function currentAverage(tx: Db | Tx, stockItemId: number): Promise<number | null> {
  const [row] = await tx
    .select({ avg: stockMovements.avgUnitCostAfterUsd })
    .from(stockMovements)
    .where(
      and(
        eq(stockMovements.stockItemId, stockItemId),
        isNull(stockMovements.deletedAt),
        isNotNull(stockMovements.avgUnitCostAfterUsd),
      ),
    )
    .orderBy(desc(stockMovements.movedAt), desc(stockMovements.id))
    .limit(1);
  return row?.avg ?? null;
}

/**
 * Writes one movement. A costed stock-in (+amount with unit cost) updates the weighted
 * average (D23, D38); everything else carries the current average forward unchanged.
 * Call inside the transaction that writes the business row (purchase, print, sale…).
 */
export async function recordMovement(tx: Tx, m: NewMovement) {
  const before = await onHand(tx, m.stockItemId);
  const avg = await currentAverage(tx, m.stockItemId);
  const isCostedIn = m.amount > 0 && m.unitCostUsd != null;
  const avgAfter = isCostedIn ? weightedAverage(before, avg, m.amount, m.unitCostUsd!) : avg;
  const [row] = await tx
    .insert(stockMovements)
    .values({ ...m, avgUnitCostAfterUsd: avgAfter })
    .returning();
  return row!;
}

/**
 * Plan §3.10: after an edit or delete of a past movement, replay the item's averages
 * in time order so every later movement's average is right again.
 */
export async function replayAverages(tx: Tx, stockItemId: number) {
  const rows = await tx
    .select()
    .from(stockMovements)
    .where(and(eq(stockMovements.stockItemId, stockItemId), isNull(stockMovements.deletedAt)))
    .orderBy(asc(stockMovements.movedAt), asc(stockMovements.id));
  let qty = 0;
  let avg: number | null = null;
  for (const r of rows) {
    if (r.amount > 0 && r.unitCostUsd != null) avg = weightedAverage(qty, avg, r.amount, r.unitCostUsd);
    qty += r.amount;
    if (r.avgUnitCostAfterUsd !== avg) {
      await tx.update(stockMovements).set({ avgUnitCostAfterUsd: avg }).where(eq(stockMovements.id, r.id));
    }
  }
}

/** On hand and latest average cost for many items in two queries (Stock, Adjust stock). */
export async function onHandAndAverage(tx: Db | Tx, ids: number[]) {
  const out = new Map<number, { onHand: number; avg: number | null }>();
  if (!ids.length) return out;
  const [sums, avgs] = await Promise.all([
    tx
      .select({ id: stockMovements.stockItemId, q: sql<string>`coalesce(sum(${stockMovements.amount}), 0)` })
      .from(stockMovements)
      .where(and(inArray(stockMovements.stockItemId, ids), isNull(stockMovements.deletedAt)))
      .groupBy(stockMovements.stockItemId),
    tx
      .selectDistinctOn([stockMovements.stockItemId], {
        id: stockMovements.stockItemId,
        avg: stockMovements.avgUnitCostAfterUsd,
      })
      .from(stockMovements)
      .where(
        and(
          inArray(stockMovements.stockItemId, ids),
          isNull(stockMovements.deletedAt),
          isNotNull(stockMovements.avgUnitCostAfterUsd),
        ),
      )
      .orderBy(stockMovements.stockItemId, desc(stockMovements.movedAt), desc(stockMovements.id)),
  ]);
  for (const id of ids) out.set(id, { onHand: 0, avg: null });
  for (const s of sums) out.get(s.id)!.onHand = Number(s.q);
  for (const a of avgs) out.get(a.id)!.avg = a.avg;
  return out;
}

const REASON: Record<string, string> = {
  purchase: "Bought",
  print: "Printed",
  sale: "Sold",
  assembly_in: "Assembled",
  assembly_out: "Used in assembly",
  weigh_in: "Weighed",
  count: "Counted",
  waste: "Written off",
  fitted: "Fitted to a machine",
};

/**
 * Every in and out of one stock item (Joe, Jan 2): newest first, with the running total after each
 * and where it came from. Filament used by a print shows as "Used in print".
 */
export async function movementsOf(db: Db | Tx, stockItemId: number) {
  const rows = await db
    .select({
      id: stockMovements.id,
      movedAt: stockMovements.movedAt,
      amount: stockMovements.amount,
      reason: stockMovements.reason,
      unitCostUsd: stockMovements.unitCostUsd,
      printJobId: stockMovements.printJobId,
      orderId: orderItems.orderId,
      purchaseId: expenses.purchaseId,
      machineId: stockMovements.machineId,
      machineName: machines.name,
      note: adjustments.reason,
    })
    .from(stockMovements)
    .leftJoin(orderItems, eq(orderItems.id, stockMovements.orderItemId))
    .leftJoin(expenses, eq(expenses.id, stockMovements.expenseId))
    .leftJoin(machines, eq(machines.id, stockMovements.machineId))
    .leftJoin(adjustments, eq(adjustments.id, stockMovements.adjustmentId))
    .where(and(eq(stockMovements.stockItemId, stockItemId), isNull(stockMovements.deletedAt)))
    .orderBy(asc(stockMovements.movedAt), asc(stockMovements.id));
  let total = 0;
  const out = rows.map((r) => {
    total += r.amount;
    const what =
      r.reason === "print" && r.amount < 0 ? "Used in print" : (REASON[r.reason] ?? r.reason.replace(/_/g, " "));
    const href =
      r.printJobId != null
        ? `/print/${r.printJobId}`
        : r.orderId != null
          ? `/orders/${r.orderId}`
          : r.purchaseId != null
            ? `/purchases/${r.purchaseId}`
            : r.machineId != null
              ? `/machines/${r.machineId}`
              : null;
    const source =
      r.printJobId != null
        ? `Print #${r.printJobId}`
        : r.orderId != null
          ? `Order #${r.orderId}`
          : r.purchaseId != null
            ? `Purchase #${r.purchaseId}`
            : (r.machineName ?? r.note ?? null);
    return {
      id: r.id,
      movedAt: r.movedAt,
      amount: r.amount,
      after: total,
      what,
      source,
      href,
      unitCostUsd: r.unitCostUsd,
    };
  });
  return out.reverse();
}
