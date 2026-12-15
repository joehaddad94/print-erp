import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { editLog, machines, products, stockItems } from "@/db/schema";
import { seed } from "@/db/seed";
import { addPart, stockFor } from "@/server/assembly/service";
import { expenseSchema } from "@/server/expenses/schema";
import { createExpense } from "@/server/expenses/service";
import { addLine, createOrder } from "@/server/orders/service";
import { startJob } from "@/server/printing/service";
import { kindChangeBlockers, ProductKindError, setProductKind, updateProduct } from "@/server/products/service";
import { importSchema } from "@/server/recipes/schema";
import { ImportError, importRecipe } from "@/server/recipes/service";
import { putLocal } from "@/server/storage";
import { syntheticColourGcode } from "../support/synthetic-gcode";
import { setupTestDb } from "./helpers";

const { db } = setupTestDb();

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "print-erp-kind-"));
  process.env.LOCAL_UPLOAD_DIR = dir;
  delete process.env.BLOB_READ_WRITE_TOKEN;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const product = async (name: string, kind: "product" | "part" = "product") =>
  (
    await db
      .insert(products)
      .values({ name, kind, salePriceUsd: kind === "part" ? null : 5 })
      .returning()
  )[0]!.id;

const kindOf = async (id: number) => (await db.select().from(products).where(eq(products.id, id)))[0]!;
const stockType = async (id: number) => (await db.select().from(stockItems).where(eq(stockItems.id, id)))[0]!.type;

async function file(name: string, items: Record<string, unknown>[]) {
  const text = syntheticColourGcode({ parts: [10], objects: [{ name: `${name}.stl`, ids: ["1"] }] });
  const fileUrl = await putLocal(`${name}.gcode`, new TextEncoder().encode(text));
  return importSchema.parse({ fileUrl, fileName: `${name}.gcode`, name, recipeGroup: null, changeNote: null, items });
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

describe("Product or part (Joe, Dec 15)", () => {
  it("is the item's own type: switching to part clears its price, moves its stock to Parts, and is logged", async () => {
    const id = await product("Tray");
    const stock = await stockFor(db, id);
    expect(await stockType(stock)).toBe("finished_product");

    await db.transaction((tx) => setProductKind(tx, id, "part"));
    expect(await kindOf(id)).toMatchObject({ kind: "part", salePriceUsd: null, packagingItemId: null });
    expect(await stockType(stock)).toBe("printed_part");
    const fields = (await db.select().from(editLog)).map((l) => [l.tableName, l.field]);
    expect(fields).toEqual(
      expect.arrayContaining([
        ["products", "kind"],
        ["products", "sale_price_usd"],
        ["stock_items", "type"],
      ]),
    );

    await db.transaction((tx) => setProductKind(tx, id, "product"));
    expect((await kindOf(id)).kind).toBe("product");
    expect(await stockType(stock)).toBe("finished_product");
  });

  it("refuses a change that would break what relies on it", async () => {
    const sold = await product("Holder");
    const order = await newOrder();
    await addLine(db, order, { productId: sold, quantity: 1, unitPrice: null, customization: null });
    expect(await kindChangeBlockers(db, sold, "part")).toEqual([
      `Holder is on order #${order}. A part can't be sold: deliver, cancel or remove that line first.`,
    ]);
    await expect(db.transaction((tx) => setProductKind(tx, sold, "part"))).rejects.toBeInstanceOf(ProductKindError);

    const stand = await product("Stand");
    const leg = await product("Leg", "part");
    await addPart(db, stand, leg, 2);
    expect(await kindChangeBlockers(db, leg, "product")).toEqual([
      "Leg is in the parts list of Stand. Take it off that list first.",
    ]);
    expect(await kindChangeBlockers(db, stand, "part")).toEqual([
      "Stand has its own parts list. A part can't: empty that list first.",
    ]);
    // The product page's Type edit goes through the same check.
    await expect(
      updateProduct(db, leg, {
        name: "Leg",
        variant: null,
        kind: "product",
        salePriceUsd: null,
        packagingItemId: null,
      }),
    ).rejects.toBeInstanceOf(ProductKindError);
    expect((await kindOf(leg)).kind).toBe("part");
  });

  it("Import: a new item is saved as the type chosen; an existing one is switched", async () => {
    const tray = await product("Tray");
    const r = await importRecipe(
      db,
      await file("Organiser", [
        { productId: null, newProductName: "Pen cup", kind: "part", objectName: null, qty: 1, gramsPerPiece: 5 },
        { productId: tray, newProductName: null, kind: "part", objectName: null, qty: 1, gramsPerPiece: 5 },
      ]),
    );
    expect(r.version).toBe(1);
    const [cup] = await db.select().from(products).where(eq(products.name, "Pen cup"));
    expect(cup!.kind).toBe("part");
    expect((await kindOf(tray)).kind).toBe("part");
  });

  it("Import: a refused switch names the plate row and saves nothing", async () => {
    const sold = await product("Holder");
    const order = await newOrder();
    await addLine(db, order, { productId: sold, quantity: 1, unitPrice: null, customization: null });
    const err = await importRecipe(
      db,
      await file("Holder plate", [
        { productId: sold, newProductName: null, kind: "part", objectName: null, qty: 1, gramsPerPiece: 10 },
      ]),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(ImportError);
    expect(err.field).toBe("items.0.kind");
    expect((await kindOf(sold)).kind).toBe("product");
  });

  it("Start print from a saved recipe switches the items Joe marked", async () => {
    await seed(db);
    await createExpense(
      db,
      expenseSchema.parse({
        spentOn: "2026-12-01",
        category: "filament",
        amount: "20",
        currency: "USD",
        grams: "1000",
        newMaterial: "PLA",
        newColor: "Black",
      }),
    );
    const [fil] = await db.select().from(stockItems).where(eq(stockItems.color, "Black"));
    const printer = (await db.select().from(machines).where(eq(machines.type, "printer")))[0]!.id;
    const r = await importRecipe(
      db,
      await file("Arm", [{ productId: null, newProductName: "Arm", objectName: null, qty: 1, gramsPerPiece: 10 }]),
    );
    const [arm] = await db.select().from(products).where(eq(products.name, "Arm"));
    expect(arm!.kind).toBe("product");
    await startJob(db, {
      recipeId: r.id,
      machineId: printer,
      filamentId: fil!.id,
      secondFilamentId: null,
      firstFilamentGrams: null,
      kinds: { [arm!.id]: "part" },
    });
    expect((await kindOf(arm!.id)).kind).toBe("part");
  });
});
