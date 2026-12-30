import { and, desc, eq, isNull } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type * as schema from "@/db/schema";
import { editLog, machines, stockItems, stockMovements } from "@/db/schema";
import { softDeleteLogged, type Tx } from "@/server/edits/engine";
import { currentAverage, onHand, recordMovement, replayAverages } from "@/server/stock/ledger";

type Db = PostgresJsDatabase<typeof schema>;

export class FitError extends Error {}

export type FitInput = {
  stockItemId: number;
  machineId: number;
  qty: number;
  /** yyyy-mm-dd, the day it was fitted. */
  fittedOn: string;
  note: string | null;
};

/**
 * Fit a machine part (Dec 30, Joe): N pieces leave stock at today's average cost and are logged
 * against the machine. Spending only: print costs don't change (machine wear stays price ÷ life).
 * Fitting more than is in stock is refused, so the count stays honest; buy or count it first.
 */
export async function fitPart(db: Db, i: FitInput, userId?: number) {
  return db.transaction(async (tx) => {
    const [item] = await tx
      .select()
      .from(stockItems)
      .where(and(eq(stockItems.id, i.stockItemId), isNull(stockItems.deletedAt)))
      .for("update");
    if (!item || item.type !== "machine_part") throw new FitError("Choose a machine part.");
    const [machine] = await tx
      .select({ id: machines.id, name: machines.name })
      .from(machines)
      .where(and(eq(machines.id, i.machineId), isNull(machines.deletedAt)));
    if (!machine) throw new FitError("Choose the machine it went into.");
    if (!Number.isInteger(i.qty) || i.qty <= 0) throw new FitError("Enter how many, a whole number.");
    const have = await onHand(tx, item.id);
    if (have < i.qty)
      throw new FitError(
        have <= 0
          ? `No ${item.name} in stock. Add the purchase first, or count what you have.`
          : `Only ${have} ${item.name} in stock.`,
      );
    const avg = await currentAverage(tx, item.id);
    const movement = await recordMovement(tx, {
      stockItemId: item.id,
      amount: -i.qty,
      reason: "fitted",
      machineId: machine.id,
      unitCostUsd: avg,
      movedAt: new Date(`${i.fittedOn}T12:00:00Z`),
      notes: i.note,
    });
    await tx.insert(editLog).values({
      tableName: "stock_items",
      rowId: item.id,
      field: "on_hand",
      oldValue: have,
      newValue: have - i.qty,
      reason: `Fitted to ${machine.name}${i.note ? ` · ${i.note}` : ""}`,
      action: "edit",
      editedBy: userId ?? null,
    });
    return { movementId: movement.id, item: item.name, machine: machine.name, left: have - i.qty };
  });
}

/** Undo a part fitted by mistake (owner): it goes back into stock. Soft, logged (D13). */
export async function unfitPart(db: Db, movementId: number, userId?: number) {
  return db.transaction(async (tx) => {
    const [m] = await tx
      .select()
      .from(stockMovements)
      .where(
        and(eq(stockMovements.id, movementId), eq(stockMovements.reason, "fitted"), isNull(stockMovements.deletedAt)),
      );
    if (!m) throw new FitError("That fitted part was already undone.");
    await softDeleteLogged(tx, stockMovements, m.id, { userId, reason: "Fitted by mistake: back in stock" });
    await replayAverages(tx, m.stockItemId);
    return { machineId: m.machineId, stockItemId: m.stockItemId };
  });
}

export type FittedPart = Awaited<ReturnType<typeof partsFitted>>[number];

/** What was fitted, newest first: to one machine, or of one part. Cost = pieces × average when fitted. */
export async function partsFitted(db: Db | Tx, by: { machineId?: number; stockItemId?: number }) {
  const rows = await db
    .select({
      id: stockMovements.id,
      movedAt: stockMovements.movedAt,
      amount: stockMovements.amount,
      unitCostUsd: stockMovements.unitCostUsd,
      note: stockMovements.notes,
      stockItemId: stockItems.id,
      part: stockItems.name,
      machineId: machines.id,
      machine: machines.name,
    })
    .from(stockMovements)
    .innerJoin(stockItems, eq(stockItems.id, stockMovements.stockItemId))
    .innerJoin(machines, eq(machines.id, stockMovements.machineId))
    .where(
      and(
        eq(stockMovements.reason, "fitted"),
        isNull(stockMovements.deletedAt),
        by.machineId == null ? undefined : eq(stockMovements.machineId, by.machineId),
        by.stockItemId == null ? undefined : eq(stockMovements.stockItemId, by.stockItemId),
      ),
    )
    .orderBy(desc(stockMovements.movedAt), desc(stockMovements.id));
  return rows.map((r) => {
    const qty = -r.amount;
    return { ...r, qty, costUsd: r.unitCostUsd == null ? null : qty * r.unitCostUsd };
  });
}
