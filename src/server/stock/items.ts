import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type * as schema from "@/db/schema";
import { stockItems } from "@/db/schema";
import type { Tx } from "@/server/edits/engine";
import { recordMovement } from "./ledger";

type Db = PostgresJsDatabase<typeof schema>;

export type NewStockItem = {
  type: "filament" | "packaging" | "other";
  material: string | null;
  color: string | null;
  name: string | null;
  reorderLevel: number | null;
  /** Opening count (grams for filament, pieces otherwise) and the price paid: per kg, or each. */
  quantity: number | null;
  price: number | null;
};

export class StockItemError extends Error {}

/**
 * A product's pieces stock item: the live one, else the one deleted with the product (Products →
 * Delete), so an old print or assembly of a deleted product moves the same stock Restore brings back.
 */
export async function stockItemOf(tx: Db | Tx, productId: number): Promise<number | null> {
  const [s] = await tx
    .select({ id: stockItems.id })
    .from(stockItems)
    .where(eq(stockItems.productId, productId))
    .orderBy(sql`${stockItems.deletedAt} desc nulls first`, desc(stockItems.id))
    .limit(1);
  return s?.id ?? null;
}

/**
 * New stock item (prototype /stock/new): something you already have, or will buy. An opening
 * count is a stock count at the price paid, not a purchase: no money is recorded.
 */
export async function createStockItem(db: Db, i: NewStockItem) {
  const filament = i.type === "filament";
  const name = (filament ? `${i.material} ${i.color}` : i.name!).replace(/\s+/g, " ").trim();
  return db.transaction(async (tx) => {
    const [dup] = await tx
      .select({ id: stockItems.id })
      .from(stockItems)
      .where(and(isNull(stockItems.deletedAt), sql`lower(${stockItems.name}) = lower(${name})`))
      .limit(1);
    if (dup) throw new StockItemError(`“${name}” is already in stock.`);
    const [item] = await tx
      .insert(stockItems)
      .values({
        name,
        type: filament ? "filament" : "consumable",
        unit: filament ? "grams" : "pieces",
        material: filament ? i.material : null,
        color: filament ? i.color : null,
        reorderLevel: i.reorderLevel,
      })
      .returning({ id: stockItems.id });
    if (i.quantity) {
      await recordMovement(tx, {
        stockItemId: item!.id,
        amount: i.quantity,
        reason: "count",
        unitCostUsd: filament ? i.price! / 1000 : i.price!,
      });
    }
    return { id: item!.id, name };
  });
}
