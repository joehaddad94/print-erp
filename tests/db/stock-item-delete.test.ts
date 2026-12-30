import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { editLog, products, stockItems } from "@/db/schema";
import { setPassword } from "@/server/auth/service";
import { historyFeed, restoreChange } from "@/server/history/service";
import { createStockItem, deleteStockItem, StockItemError, stockItemDeleteCheck } from "@/server/stock/items";
import { adjustStock } from "@/server/stock/adjust";
import { setupTestDb } from "./helpers";

const { db } = setupTestDb();

let joe: number;
beforeEach(async () => {
  joe = await setPassword(db, "joe", "correct horse battery");
});

const make = (name: string, quantity: number | null = null) =>
  createStockItem(db, {
    type: "packaging",
    material: null,
    color: null,
    name,
    reorderLevel: null,
    quantity,
    price: quantity ? 0.5 : null,
  });

describe("Delete a stock item (Joe, Dec 30)", () => {
  it("blocked while it has stock or is a product's box; then soft-deleted, logged and restorable", async () => {
    const { id } = await make("Box typo", 3);
    const [p] = await db.insert(products).values({ name: "Clip", salePriceUsd: 2, packagingItemId: id }).returning();
    const check = await stockItemDeleteCheck(db, id);
    expect(check.blockers).toHaveLength(2);
    expect(check.blockers[0]).toMatch(/3 pcs still in stock/);
    expect(check.blockers[1]).toMatch(/packaging for Clip/);
    await expect(deleteStockItem(db, id, joe)).rejects.toThrow(StockItemError);

    await adjustStock(db, { stockItemId: id, mode: "count", count: 0, reason: "Counted", note: null });
    await db.update(products).set({ packagingItemId: null }).where(eq(products.id, p!.id));
    await deleteStockItem(db, id, joe);
    const [gone] = await db.select().from(stockItems).where(eq(stockItems.id, id));
    expect(gone!.deletedAt).not.toBeNull();

    const [log] = await db
      .select()
      .from(editLog)
      .where(and(eq(editLog.tableName, "stock_items"), eq(editLog.rowId, id), eq(editLog.action, "delete")));
    const feed = await historyFeed(db, { area: "stock" });
    expect(feed.find((h) => h.id === log!.id)?.restorable).toBe(true);
    expect(await restoreChange(db, log!.id, joe)).toEqual({ ok: true });
    const [back] = await db.select().from(stockItems).where(eq(stockItems.id, id));
    expect(back!.deletedAt).toBeNull();
  });

  it("restore is refused when a live item took the same name", async () => {
    const { id } = await make("Bag");
    await deleteStockItem(db, id, joe);
    await make("bag");
    const [log] = await db
      .select()
      .from(editLog)
      .where(and(eq(editLog.tableName, "stock_items"), eq(editLog.rowId, id), eq(editLog.action, "delete")));
    const r = await restoreChange(db, log!.id, joe);
    expect(r.ok).toBe(false);
  });
});
