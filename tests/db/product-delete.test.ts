import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { editLog, products, recipeItems, recipes, stockItems } from "@/db/schema";
import { addPart, stockFor } from "@/server/assembly/service";
import { setPassword } from "@/server/auth/service";
import { historyFeed, restoreChange } from "@/server/history/service";
import { addLine, createOrder, deleteLine, setStatus } from "@/server/orders/service";
import { productTable } from "@/server/products/catalogue";
import { deleteProduct, productDeleteCheck, ProductDeleteError } from "@/server/products/service";
import { listRecipes } from "@/server/recipes/service";
import { onHand, recordMovement } from "@/server/stock/ledger";
import { setupTestDb } from "./helpers";

const { db } = setupTestDb();

async function clipWithStock(qty = 3) {
  const [p] = await db.insert(products).values({ name: "Clip", salePriceUsd: 4 }).returning();
  const stock = await stockFor(db, p!.id);
  if (qty)
    await db.transaction((tx) =>
      recordMovement(tx, {
        stockItemId: stock,
        amount: qty,
        reason: "print",
        unitCostUsd: 0.5,
        labourMinutesPerUnit: 1,
      }),
    );
  return { id: p!.id, stock };
}

const newOrder = () =>
  createOrder(db, {
    channel: "whatsapp",
    customerId: null,
    newCustomerName: null,
    dueOn: null,
    currency: "USD",
    rateToUsd: 1,
    deliveryCharge: null,
    deliveredBy: null,
    notes: null,
  });

describe("P-DEL delete a product (owner only, soft)", () => {
  it("hides the product, its stock and its recipes; keeps every movement; logs both", async () => {
    const joe = await setPassword(db, "joe", "correct horse battery");
    const c = await clipWithStock(3);
    const [r] = await db
      .insert(recipes)
      .values({
        name: "Clip plate",
        fileBlobUrl: "local://x",
        fileName: "x.gcode",
        fileSizeBytes: 1,
        fileSha256: "a".repeat(64),
        parser: "t",
        parserVersion: "1",
        totalGrams: 10,
      })
      .returning();
    await db.insert(recipeItems).values({ recipeId: r!.id, productId: c.id, qtyOnPlate: 1, gramsPerPiece: 10 });

    const check = await productDeleteCheck(db, c.id);
    expect(check).toMatchObject({ blockers: [], onHand: 3, recipeCount: 1 });
    expect(check.stockValueUsd).toBeCloseTo(1.5, 5);

    await deleteProduct(db, c.id, joe);
    expect((await productTable(db)).map((p) => p.id)).not.toContain(c.id);
    expect(await listRecipes(db)).toHaveLength(0);
    const [s] = await db.select().from(stockItems).where(eq(stockItems.id, c.stock));
    expect(s!.deletedAt).not.toBeNull();
    expect(await onHand(db, c.stock)).toBe(3); // ledger untouched
    // An old print or assembly of it still finds the same stock item, not a new one.
    expect(await stockFor(db, c.id)).toBe(c.stock);

    const logs = await db.select().from(editLog);
    expect(logs.map((l) => [l.tableName, l.action])).toEqual([
      ["products", "delete"],
      ["stock_items", "delete"],
    ]);

    const del = (await historyFeed(db)).find((h) => h.table === "products")!;
    expect(del.restorable).toBe(true);
    expect(await restoreChange(db, del.id, joe)).toEqual({ ok: true });
    expect((await productTable(db)).find((p) => p.id === c.id)?.onHand).toBe(3);
    expect(await listRecipes(db)).toHaveLength(1);
  });

  it("refuses while an open order or quote has it; allowed once the line is gone", async () => {
    const c = await clipWithStock(0);
    const order = await newOrder();
    const line = await addLine(db, order, { productId: c.id, quantity: 2, unitPrice: null, customization: null });
    const check = await productDeleteCheck(db, c.id);
    expect(check.blockers).toHaveLength(1);
    expect(check.blockers[0]).toMatch(new RegExp(`#${order}`));
    await expect(deleteProduct(db, c.id, 1)).rejects.toBeInstanceOf(ProductDeleteError);

    await deleteLine(db, line);
    expect((await productDeleteCheck(db, c.id)).blockers).toEqual([]);
  });

  it("a cancelled order doesn't block", async () => {
    const c = await clipWithStock(0);
    const order = await newOrder();
    await addLine(db, order, { productId: c.id, quantity: 1, unitPrice: null, customization: null });
    await setStatus(db, order, "cancelled");
    expect((await productDeleteCheck(db, c.id)).blockers).toEqual([]);
  });

  it("refuses a part that a live product is built from", async () => {
    const [stand] = await db.insert(products).values({ name: "Stand", salePriceUsd: 9 }).returning();
    const [leg] = await db.insert(products).values({ name: "Leg", kind: "part" }).returning();
    await addPart(db, stand!.id, leg!.id, 2);
    const check = await productDeleteCheck(db, leg!.id);
    expect(check.blockers).toEqual(["Stand is built from it. Take it off that parts list first."]);
    // The assembled product itself can go; its parts list goes with it.
    expect((await productDeleteCheck(db, stand!.id)).blockers).toEqual([]);
  });
});
