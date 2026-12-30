import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type * as schema from "@/db/schema";
import { adjustments, editLog, products, stockItems, stockMovements } from "@/db/schema";
import type { Tx } from "@/server/edits/engine";
import { allocate, fitColourReservations } from "@/server/orders/allocate";
import { NO_COLOUR, cleanColour, colourItem, lockProduct, sameColour } from "@/server/stock/colours";
import { currentAverage, onHand, recordMovement } from "@/server/stock/ledger";

type Db = PostgresJsDatabase<typeof schema>;

export const ADJUST_REASONS = [
  "Weighed",
  "Counted",
  "Damaged or broken",
  "Lost",
  "Found",
  "Sample or gift",
  "Other",
] as const;

export class AdjustError extends Error {}

export type AdjustInput = {
  stockItemId: number;
  /** weigh = filament on the scale; count = you have N now; delta = add or remove N. */
  mode: "weigh" | "count" | "delta";
  scaleG?: number | null;
  emptySpoolG?: number | null;
  /** How many open spools are on the scale together; each one's empty weight comes off (D23). */
  spools?: number | null;
  /** Price paid (USD per gram or per piece) for stock added to an item that has no cost yet. */
  unitCostUsd?: number | null;
  count?: number | null;
  delta?: number | null;
  reason: (typeof ADJUST_REASONS)[number];
  note: string | null;
};

/**
 * R6 Adjust stock (owner only): set what the app thinks you have. One adjustment row, one
 * movement (removed stock is written off at the average cost), one History line with the reason.
 * Pieces of a product that appear go to open orders (R4).
 */
export async function adjustStock(db: Db, i: AdjustInput, userId?: number, now = new Date()) {
  return db.transaction(async (tx) => {
    const [item] = await tx
      .select()
      .from(stockItems)
      .where(and(eq(stockItems.id, i.stockItemId), isNull(stockItems.deletedAt)));
    if (!item) throw new AdjustError("Choose a stock item.");
    const expected = await onHand(tx, item.id);
    let measured: number;
    if (i.mode === "weigh") {
      if (item.type !== "filament") throw new AdjustError("Weighing is for filament. Use New count.");
      if (i.scaleG == null || i.emptySpoolG == null)
        throw new AdjustError("Enter the scale reading and the empty spool.");
      const spools = i.spools ?? 1;
      if (!Number.isInteger(spools) || spools < 1) throw new AdjustError("Spools weighed is a whole number.");
      measured = Math.max(0, i.scaleG - spools * i.emptySpoolG);
    } else if (i.mode === "count") {
      if (i.count == null || i.count < 0) throw new AdjustError("Enter what you have now.");
      measured = i.count;
    } else {
      if (i.delta == null || i.delta === 0) throw new AdjustError("Enter how much to add or remove.");
      measured = expected + i.delta;
    }
    if (item.unit === "pieces" && !Number.isInteger(measured)) throw new AdjustError("Pieces are whole numbers.");
    const difference = measured - expected;
    if (Math.abs(difference) < 1e-9) throw new AdjustError("That is what the app already has. Nothing to change.");
    // Stock added to an item that never had a cost would make prints and sales using it free.
    const average = await currentAverage(tx, item.id);
    const addCost = difference > 0 && average == null ? (i.unitCostUsd ?? null) : null;
    if (difference > 0 && average == null && addCost == null)
      throw new AdjustError(`${item.name} has no price yet. Enter the price paid, so what uses it has a cost.`);
    const reason = i.note ? `${i.reason} · ${i.note}` : i.reason;
    const [adj] = await tx
      .insert(adjustments)
      .values({
        type: i.mode === "weigh" ? "weigh_in" : "count",
        stockItemId: item.id,
        expected,
        measured,
        spoolsWeighed: i.mode === "weigh" ? (i.spools ?? 1) : null,
        difference,
        reason,
      })
      .returning();
    await recordMovement(tx, {
      stockItemId: item.id,
      amount: difference,
      reason: i.mode === "weigh" ? "weigh_in" : "count",
      movedAt: now,
      adjustmentId: adj!.id,
      unitCostUsd: addCost,
    });
    if (i.mode === "weigh" && item.emptySpoolWeightG !== i.emptySpoolG)
      await tx.update(stockItems).set({ emptySpoolWeightG: i.emptySpoolG }).where(eq(stockItems.id, item.id));
    await tx.insert(editLog).values({
      tableName: "stock_items",
      rowId: item.id,
      field: "on_hand",
      oldValue: expected,
      newValue: measured,
      reason,
      action: "edit",
      editedBy: userId ?? null,
      editedAt: now,
    });
    if (difference < 0 && item.productId != null) await fitColourReservations(tx, item.productId, userId);
    if (difference > 0 && item.productId != null) await allocate(tx, item.productId, userId);
    return { item: item.name, unit: item.unit, expected, measured, difference };
  });
}

/**
 * Change the colour of pieces already in stock (Dec 28, owner only): N pieces of a product leave
 * one colour and arrive in another at the same average cost. This is how stock from before colours
 * ("No colour") gets its colours, and how a wrong colour is fixed. Two counts, two History lines.
 */
export async function moveColour(
  db: Db,
  i: { productId: number; from: string | null; to: string | null; qty: number },
  userId?: number,
  now = new Date(),
) {
  return db.transaction(async (tx) => {
    const from = cleanColour(i.from);
    const to = cleanColour(i.to);
    if (!Number.isInteger(i.qty) || i.qty <= 0) throw new AdjustError("Enter how many pieces, a whole number.");
    if (sameColour(from, to)) throw new AdjustError("Choose a different colour to move them to.");
    const [p] = await tx
      .select({ id: products.id })
      .from(products)
      .where(and(eq(products.id, i.productId), isNull(products.deletedAt)));
    if (!p) throw new AdjustError("That product no longer exists.");
    await lockProduct(tx, i.productId);
    const fromId = await colourItem(tx, i.productId, from, { create: false });
    const have = fromId == null ? 0 : await onHand(tx, fromId);
    if (fromId == null || have < i.qty)
      throw new AdjustError(`Only ${Math.max(0, have)} ${from ?? NO_COLOUR.toLowerCase()} in stock.`);
    const toId = (await colourItem(tx, i.productId, to))!;
    const cost = await currentAverage(tx, fromId);
    const why = `Colour changed: ${from ?? NO_COLOUR} → ${to ?? NO_COLOUR}`;
    const toHave = await onHand(tx, toId);
    for (const [id, expected, diff] of [
      [fromId, have, -i.qty],
      [toId, toHave, i.qty],
    ] as const) {
      const [adj] = await tx
        .insert(adjustments)
        .values({ type: "count", stockItemId: id, expected, measured: expected + diff, difference: diff, reason: why })
        .returning();
      await recordMovement(tx, {
        stockItemId: id,
        amount: diff,
        reason: "count",
        movedAt: now,
        adjustmentId: adj!.id,
        // Pieces keep what they cost and the minutes they took.
        unitCostUsd: diff > 0 ? cost : null,
        labourMinutesPerUnit: diff > 0 ? await lastMinutes(tx, fromId) : null,
      });
      await tx.insert(editLog).values({
        tableName: "stock_items",
        rowId: id,
        field: "on_hand",
        oldValue: expected,
        newValue: expected + diff,
        reason: why,
        action: "edit",
        editedBy: userId ?? null,
        editedAt: now,
      });
    }
    await fitColourReservations(tx, i.productId, userId);
    await allocate(tx, i.productId, userId);
    return { from, to, qty: i.qty };
  });
}

async function lastMinutes(tx: Tx, stockItemId: number) {
  const [m] = await tx
    .select({ v: stockMovements.labourMinutesPerUnit })
    .from(stockMovements)
    .where(
      and(
        eq(stockMovements.stockItemId, stockItemId),
        isNull(stockMovements.deletedAt),
        sql`${stockMovements.amount} > 0`,
        sql`${stockMovements.labourMinutesPerUnit} is not null`,
      ),
    )
    .orderBy(desc(stockMovements.movedAt), desc(stockMovements.id))
    .limit(1);
  return m?.v ?? null;
}
