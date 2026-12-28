import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { editLog, products, stockItems } from "@/db/schema";
import { setPassword } from "@/server/auth/service";
import { restoreChange } from "@/server/history/service";
import { updateProduct } from "@/server/products/service";
import { StockItemError, updateStockItem } from "@/server/stock/items";
import { currentAverage, onHand, recordMovement } from "@/server/stock/ledger";
import { setupTestDb } from "./helpers";

const { db } = setupTestDb();

let joe: number;
let pla: number;
let box: number;
beforeEach(async () => {
  joe = await setPassword(db, "joe", "correct horse battery");
  const [f] = await db
    .insert(stockItems)
    .values({ name: "PLA Whte", type: "filament", unit: "grams", material: "PLA", color: "Whte" })
    .returning();
  pla = f!.id;
  const [b] = await db.insert(stockItems).values({ name: "Box S", type: "consumable", unit: "pieces" }).returning();
  box = b!.id;
  await db.transaction((tx) =>
    recordMovement(tx, { stockItemId: pla, amount: 1000, reason: "purchase", unitCostUsd: 0.019 }),
  );
});

const edit = (o: Partial<Parameters<typeof updateStockItem>[2]>) => ({
  material: null,
  color: null,
  name: null,
  reorderLevel: null,
  emptySpoolWeightG: null,
  ...o,
});

describe("Edit a stock item (Dec 28)", () => {
  it("filament: fixing the colour renames it, keeps its stock and average, and is logged", async () => {
    const r = await updateStockItem(db, pla, edit({ material: "PLA", color: " White ", reorderLevel: 200 }), joe);
    expect(r.name).toBe("PLA White");
    const [f] = await db.select().from(stockItems).where(eq(stockItems.id, pla));
    expect(f).toMatchObject({ name: "PLA White", color: "White", material: "PLA", reorderLevel: 200 });
    expect(await onHand(db, pla)).toBe(1000);
    expect(await currentAverage(db, pla)).toBeCloseTo(0.019, 6);
    const logs = await db.select().from(editLog).where(eq(editLog.tableName, "stock_items"));
    expect(logs.map((l) => l.field).sort()).toEqual(["color", "name", "reorder_level"]);
  });

  it("packaging: renames; a name already in stock is refused", async () => {
    await updateStockItem(db, box, edit({ name: "Box small 10 × 10" }), joe);
    const [b] = await db.select().from(stockItems).where(eq(stockItems.id, box));
    expect(b!.name).toBe("Box small 10 × 10");
    await expect(updateStockItem(db, box, edit({ name: "pla whte" }), joe)).rejects.toThrow(StockItemError);
  });

  it("a product's stock item is renamed on the product, and follows it there (and on Restore)", async () => {
    const [p] = await db.insert(products).values({ name: "Clip", salePriceUsd: 2 }).returning();
    const [s] = await db
      .insert(stockItems)
      .values({ name: "Clip", type: "finished_product", unit: "pieces", productId: p!.id })
      .returning();
    await expect(updateStockItem(db, s!.id, edit({ name: "Other" }), joe)).rejects.toThrow(/product page/);

    await updateProduct(
      db,
      p!.id,
      { name: "Cable clip", variant: "Black", kind: "product", salePriceUsd: 2, packagingItemId: null },
      joe,
    );
    const name = async () => (await db.select().from(stockItems).where(eq(stockItems.id, s!.id)))[0]!.name;
    expect(await name()).toBe("Cable clip (Black)");

    const [rename] = (await db.select().from(editLog).where(eq(editLog.tableName, "products"))).filter(
      (l) => l.field === "name",
    );
    const r = await restoreChange(db, rename!.id, joe);
    expect(r.ok).toBe(true);
    expect(await name()).toBe("Clip (Black)");
  });
});
