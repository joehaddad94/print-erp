import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { expenses, products, stockItems } from "@/db/schema";
import { setPassword } from "@/server/auth/service";
import { purchaseStockOptions } from "@/server/expenses/service";
import { packagingOptions } from "@/server/products/service";
import { validatePurchase } from "@/server/purchases/schema";
import { createPurchase } from "@/server/purchases/service";
import { createStockItem, StockItemError, updateStockItem } from "@/server/stock/items";
import { currentAverage, onHand } from "@/server/stock/ledger";
import { setupTestDb } from "./helpers";

const { db } = setupTestDb();

let joe: number;
beforeEach(async () => {
  joe = await setPassword(db, "joe", "correct horse battery");
});

const edit = (name: string, kind: "consumable" | "other") => ({
  material: null,
  color: null,
  name,
  reorderLevel: null,
  emptySpoolWeightG: null,
  kind,
});

describe("Other stock (Dec 30, Joe: its own group)", () => {
  it("New stock item > Other stock is type other, in pieces, never offered as packaging", async () => {
    const { id } = await createStockItem(db, {
      type: "other",
      material: null,
      color: null,
      name: "Magnets 6 × 3 mm",
      reorderLevel: 10,
      quantity: 60,
      price: 0.05,
    });
    const [m] = await db.select().from(stockItems).where(eq(stockItems.id, id));
    expect(m).toMatchObject({ type: "other", unit: "pieces" });
    expect(await onHand(db, id)).toBe(60);
    expect((await packagingOptions(db)).map((o) => o.id)).not.toContain(id);
    expect((await purchaseStockOptions(db)).find((o) => o.id === id)?.type).toBe("other");
  });

  it("an Other stock line on an invoice makes an other item at price each", async () => {
    const v = validatePurchase({
      spentOn: "2026-12-30",
      currency: "USD",
      paymentMethod: "cash",
      lines: "0",
      "category.0": "other_stock",
      "newPackagingName.0": "Screws M3",
      "pieces.0": "100",
      "amount.0": "4",
    });
    if (!v.ok) throw new Error(JSON.stringify(v.state));
    await createPurchase(db, v.header, v.lines);
    const [s] = await db.select().from(stockItems).where(eq(stockItems.name, "Screws M3"));
    expect(s).toMatchObject({ type: "other", unit: "pieces" });
    expect(await currentAverage(db, s!.id)).toBeCloseTo(0.04, 6);
  });

  it("re-tag packaging as other: its purchase lines follow; blocked while it is a product's box", async () => {
    const v = validatePurchase({
      spentOn: "2026-12-30",
      currency: "USD",
      paymentMethod: "cash",
      lines: "0",
      "category.0": "packaging",
      "newPackagingName.0": "Magnets",
      "pieces.0": "50",
      "amount.0": "5",
    });
    if (!v.ok) throw new Error(JSON.stringify(v.state));
    await createPurchase(db, v.header, v.lines);
    const [mag] = await db.select().from(stockItems).where(eq(stockItems.name, "Magnets"));
    const [p] = await db
      .insert(products)
      .values({ name: "Clip", salePriceUsd: 2, packagingItemId: mag!.id })
      .returning();
    await expect(updateStockItem(db, mag!.id, edit("Magnets", "other"), joe)).rejects.toThrow(StockItemError);
    await db.update(products).set({ packagingItemId: null }).where(eq(products.id, p!.id));
    await updateStockItem(db, mag!.id, edit("Magnets", "other"), joe);
    const [after] = await db.select().from(stockItems).where(eq(stockItems.id, mag!.id));
    expect(after!.type).toBe("other");
    const [line] = await db.select().from(expenses).where(eq(expenses.stockItemId, mag!.id));
    expect(line!.category).toBe("other_stock");
    expect(await onHand(db, mag!.id)).toBe(50);
    // and back
    await updateStockItem(db, mag!.id, edit("Magnets", "consumable"), joe);
    const [back] = await db.select().from(expenses).where(eq(expenses.stockItemId, mag!.id));
    expect(back!.category).toBe("packaging");
  });
});
