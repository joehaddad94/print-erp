import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type * as schema from "@/db/schema";
import { expenses, products, stockItems } from "@/db/schema";
import { updateLogged, type Tx } from "@/server/edits/engine";
import { colourItem } from "./colours";
import { recordMovement } from "./ledger";

type Db = PostgresJsDatabase<typeof schema>;

export type NewStockItem = {
  type: "filament" | "packaging" | "machine_part" | "other";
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
 * A product's pieces stock item in one colour (null = no colour): the live one, else the one
 * deleted with the product (Products → Delete), so an old print or assembly of a deleted product
 * moves the same stock Restore brings back.
 */
export async function stockItemOf(
  tx: Db | Tx,
  productId: number,
  colour: string | null = null,
): Promise<number | null> {
  return colourItem(tx, productId, colour, { create: false });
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
        type: filament
          ? "filament"
          : i.type === "machine_part"
            ? "machine_part"
            : i.type === "other"
              ? "other"
              : "consumable",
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

export type StockItemEdit = {
  /** Filament: what it is. Its name is always material + colour (D23). */
  material: string | null;
  color: string | null;
  /** Packaging and other stock: the name itself. */
  name: string | null;
  reorderLevel: number | null;
  emptySpoolWeightG: number | null;
  /** Packaging or other stock (Dec 30, Joe): re-tag an item once. Ignored for other types. */
  kind?: "consumable" | "other" | null;
};

/**
 * Edit a filament or packaging/other item (Dec 28). Everything refers to the item by id, so past
 * prints, purchases and costs keep pointing at it and show the new name. Finished products and parts
 * take their name from the product: rename those on the product page.
 */
export async function updateStockItem(db: Db, id: number, i: StockItemEdit, userId?: number) {
  return db.transaction(async (tx) => {
    const [item] = await tx.select().from(stockItems).where(eq(stockItems.id, id)).for("update");
    if (!item || item.deletedAt) throw new StockItemError("That stock item no longer exists.");
    if (item.productId != null)
      throw new StockItemError("This item is named after its product. Rename it on the product page.");
    const filament = item.type === "filament";
    const clean = (s: string | null) => (s ?? "").replace(/\s+/g, " ").trim();
    const name = filament ? clean(`${i.material} ${i.color}`) : clean(i.name);
    const [dup] = await tx
      .select({ id: stockItems.id })
      .from(stockItems)
      .where(and(isNull(stockItems.deletedAt), ne(stockItems.id, id), sql`lower(${stockItems.name}) = lower(${name})`))
      .limit(1);
    if (dup) throw new StockItemError(`“${name}” is already in stock.`);
    const retag =
      (item.type === "consumable" || item.type === "other") && i.kind != null && i.kind !== item.type ? i.kind : null;
    if (retag === "other") {
      const boxes = await tx
        .select({ name: products.name })
        .from(products)
        .where(and(eq(products.packagingItemId, id), isNull(products.deletedAt)));
      if (boxes.length)
        throw new StockItemError(
          `${item.name} is the packaging for ${boxes.map((b) => b.name).join(", ")}. Pick another box there first.`,
        );
    }
    if (retag) {
      // Its purchase lines follow, so Purchases files them under the right kind.
      const lines = await tx
        .select({ id: expenses.id })
        .from(expenses)
        .where(
          and(
            eq(expenses.stockItemId, id),
            isNull(expenses.deletedAt),
            inArray(expenses.category, ["packaging", "other_stock"]),
          ),
        );
      for (const l of lines)
        await updateLogged(
          tx,
          expenses,
          l.id,
          { category: retag === "other" ? "other_stock" : "packaging" },
          { userId },
        );
    }
    await updateLogged(
      tx,
      stockItems,
      id,
      filament
        ? {
            name,
            material: clean(i.material),
            color: clean(i.color),
            reorderLevel: i.reorderLevel,
            emptySpoolWeightG: i.emptySpoolWeightG,
          }
        : { name, reorderLevel: i.reorderLevel, ...(retag ? { type: retag } : {}) },
      { userId },
    );
    return { name };
  });
}
