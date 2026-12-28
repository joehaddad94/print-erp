import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { machines, orderItems, products, stockItems, stockMovements } from "@/db/schema";
import { seed } from "@/db/seed";
import { addPart, assemble, stockList } from "@/server/assembly/service";
import { expenseSchema } from "@/server/expenses/schema";
import { createExpense } from "@/server/expenses/service";
import { addLine, createOrder, deliver, getOrder, setStatus, updateLine } from "@/server/orders/service";
import {
  deleteJob,
  editFinishedJob,
  finishJob,
  getJob,
  startJob,
  type FinishFormInput,
} from "@/server/printing/service";
import { productDetail } from "@/server/products/catalogue";
import { importSchema } from "@/server/recipes/schema";
import { importRecipe } from "@/server/recipes/service";
import { setSetting } from "@/server/settings/service";
import { moveColour } from "@/server/stock/adjust";
import { colourBuckets, colourItem, freeFor } from "@/server/stock/colours";
import { currentAverage, onHand, recordMovement } from "@/server/stock/ledger";
import { putLocal } from "@/server/storage";
import { syntheticGcode } from "../support/synthetic-gcode";
import { setupTestDb } from "./helpers";

const { db } = setupTestDb();

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "print-erp-colours-"));
  process.env.LOCAL_UPLOAD_DIR = dir;
  delete process.env.BLOB_READ_WRITE_TOKEN;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let printer: number;
let black: number;
let white: number;
const filament = async (color: string, amount: string) => {
  await createExpense(
    db,
    expenseSchema.parse({
      spentOn: "2026-12-01",
      category: "filament",
      amount,
      currency: "USD",
      newMaterial: "PLA",
      newColor: color,
      grams: "1000",
    }),
  );
  const [f] = await db.select().from(stockItems).where(eq(stockItems.color, color));
  return f!.id;
};
beforeEach(async () => {
  await seed(db);
  await setSetting(db, "electricity_kwh_price", 0.64);
  const [m] = await db.select().from(machines);
  await db
    .update(machines)
    .set({ purchaseAmount: 200, expectedLifeHours: 3000, avgPowerKw: 0.12 })
    .where(eq(machines.id, m!.id));
  printer = m!.id;
  black = await filament("Black", "17.50");
  white = await filament("White", "20.00");
});

let fileN = 0;
async function recipe(name: string, pieces: number) {
  const ids = Array.from({ length: pieces }, (_, i) => String(i + 1));
  const text = syntheticGcode({ objects: [{ name: `${name}.stl`, ids }], totalGrams: 8, timeSeconds: 3600 + fileN++ });
  const fileUrl = await putLocal(`${name}.gcode`, new TextEncoder().encode(text));
  const r = await importRecipe(
    db,
    importSchema.parse({
      fileUrl,
      fileName: `${name}.gcode`,
      name,
      recipeGroup: null,
      changeNote: null,
      items: [
        { productId: null, newProductName: name, objectName: `${name}.stl`, qty: pieces, gramsPerPiece: 8 / pieces },
      ],
    }),
  );
  const [p] = await db.select().from(products).where(eq(products.name, name));
  await db.update(products).set({ salePriceUsd: 10 }).where(eq(products.id, p!.id));
  return { recipeId: r.id, productId: p!.id };
}

const finishInput = (job: Awaited<ReturnType<typeof getJob>>, o: Partial<FinishFormInput> = {}): FinishFormInput => ({
  hours: 1,
  hoursSource: "gcode_estimate",
  stoppedAtPct: 100,
  powerCut: false,
  failureReason: null,
  good: Object.fromEntries(job!.items.map((i) => [i.line.id, i.line.qtyPlanned])),
  weighed: {},
  ...o,
});

async function print(recipeId: number, o: { filamentId?: number; colour?: string | null; parts?: boolean } = {}) {
  const id = await startJob(db, {
    recipeId,
    machineId: printer,
    filamentId: o.filamentId ?? black,
    secondFilamentId: null,
    firstFilamentGrams: null,
    parts: o.parts
      ? [
          { filamentId: black, grams: 4 },
          { filamentId: white, grams: 4 },
        ]
      : null,
    ...(o.colour === undefined ? {} : { colour: o.colour }),
  });
  await finishJob(db, id, finishInput(await getJob(db, id)));
  return id;
}

const stockOf = async (productId: number, colour: string | null) => {
  const id = await colourItem(db, productId, colour, { create: false });
  return id == null ? 0 : onHand(db, id);
};

async function order(productId: number, qty: number, color: string | null, dueOn = "2026-12-30") {
  const id = await createOrder(db, {
    channel: "whatsapp",
    customerId: null,
    newCustomerName: null,
    dueOn,
    currency: "USD",
    rateToUsd: 1,
    deliveryCharge: null,
    deliveredBy: null,
    notes: null,
  });
  const line = await addLine(db, id, { productId, quantity: qty, unitPrice: null, customization: null, color });
  await setStatus(db, id, "confirmed");
  return { orderId: id, lineId: line };
}
const reserved = async (lineId: number) =>
  (await db.select().from(orderItems).where(eq(orderItems.id, lineId)))[0]!.qtyReserved;

describe("Product colours (Joe, Dec 28)", () => {
  it("a print's pieces go to stock in the filament's colour; old stock stays under No colour", async () => {
    const { recipeId, productId } = await recipe("Croix", 4);
    // Stock from before colours: an item with no colour.
    const old = (await colourItem(db, productId, null))!;
    await db.transaction((tx) =>
      recordMovement(tx, { stockItemId: old, amount: 3, reason: "count", unitCostUsd: 0.5 }),
    );

    const job = await print(recipeId);
    expect((await getJob(db, job))!.items[0]!.line.color).toBe("Black");
    expect(await stockOf(productId, "Black")).toBe(4);
    expect(await stockOf(productId, "black")).toBe(4);
    expect(await stockOf(productId, null)).toBe(3);
    const [item] = await db.select().from(stockItems).where(eq(stockItems.color, "Black"));
    expect(item!.name).toBe("PLA Black");
    const names = (await db.select().from(stockItems).where(eq(stockItems.productId, productId))).map((s) => s.name);
    expect(names.sort()).toEqual(["Croix", "Croix · Black"]);
    // The product shows every colour together.
    const p = (await productDetail(db, productId))!;
    expect(p.onHand).toBe(7);
    expect(p.colours.map((b) => [b.colour, b.onHand])).toEqual([
      [null, 3],
      ["Black", 4],
    ]);
  });

  it("the colour can be typed or left empty; two filaments make 'Black + White'", async () => {
    const { recipeId, productId } = await recipe("Star", 2);
    await print(recipeId, { colour: "  marble " });
    await print(recipeId, { colour: "" });
    await print(recipeId, { parts: true });
    expect(await stockOf(productId, "Marble")).toBe(2);
    expect(await stockOf(productId, null)).toBe(2);
    expect(await stockOf(productId, "Black + White")).toBe(2);
  });

  it("an order line for a colour reserves only that colour; 'any colour' takes what's left", async () => {
    const { recipeId, productId } = await recipe("Holder", 2);
    await print(recipeId); // 2 Black
    await print(recipeId, { filamentId: white }); // 2 White
    const red = await order(productId, 1, "Red");
    expect(await reserved(red.lineId)).toBe(0);
    const w = await order(productId, 3, "white");
    expect(await reserved(w.lineId)).toBe(2);
    const any = await order(productId, 5, null);
    expect(await reserved(any.lineId)).toBe(2);
    expect(await freeFor(db, productId, "Black")).toBe(0);
    // A red print fills the red line first: it is due as soon as the others.
    await print(recipeId, { colour: "Red" });
    expect(await reserved(red.lineId)).toBe(1);
    expect(await reserved(any.lineId)).toBe(3);
    // Changing a line's colour gives back its pieces and reserves again.
    await updateLine(db, w.lineId, { quantity: 3, unitPrice: null, customization: null, color: "Black" });
    expect(await reserved(w.lineId)).toBe(2);
    expect(await reserved(any.lineId)).toBe(3);
    expect(await freeFor(db, productId, null)).toBe(0);
    const o = (await getOrder(db, w.orderId))!;
    expect(o.lines[0]!.color).toBe("Black");
  });

  it("delivery takes a colour from its own stock and 'any colour' from no colour first", async () => {
    const { recipeId, productId } = await recipe("Cup", 2);
    const old = (await colourItem(db, productId, null))!;
    await db.transaction((tx) => recordMovement(tx, { stockItemId: old, amount: 1, reason: "count", unitCostUsd: 1 }));
    await print(recipeId); // 2 Black
    const a = await order(productId, 1, "Black");
    const b = await order(productId, 2, null);
    expect(await reserved(b.lineId)).toBe(2);
    await deliver(db, a.orderId, { deliveredBy: null, deliveryCharge: null });
    await deliver(db, b.orderId, { deliveredBy: null, deliveryCharge: null });
    expect(await stockOf(productId, null)).toBe(0);
    expect(await stockOf(productId, "Black")).toBe(0);
    const moves = await db
      .select()
      .from(stockMovements)
      .where(and(eq(stockMovements.orderItemId, b.lineId), isNull(stockMovements.deletedAt)));
    expect(moves.map((m) => m.amount).sort()).toEqual([-1, -1]);
    // Weighted: one at $1 (old stock) and one Black at its print cost.
    const blackCost = (await db.select().from(stockMovements).where(eq(stockMovements.reason, "print"))).filter(
      (m) => m.amount > 0,
    )[0]!.unitCostUsd!;
    const [line] = await db.select().from(orderItems).where(eq(orderItems.id, b.lineId));
    expect(line!.unitCostUsd).toBeCloseTo((1 + blackCost) / 2, 5);
  });

  it("Change colour moves pieces with their cost; orders for that colour reserve them", async () => {
    const { productId } = await recipe("Racket", 1);
    const old = (await colourItem(db, productId, null))!;
    await db.transaction((tx) => recordMovement(tx, { stockItemId: old, amount: 5, reason: "count", unitCostUsd: 2 }));
    const red = await order(productId, 2, "Red");
    expect(await reserved(red.lineId)).toBe(0);
    await moveColour(db, { productId, from: null, to: "Red", qty: 3 });
    expect(await stockOf(productId, null)).toBe(2);
    expect(await stockOf(productId, "Red")).toBe(3);
    expect(await currentAverage(db, (await colourItem(db, productId, "Red"))!)).toBeCloseTo(2, 5);
    expect(await reserved(red.lineId)).toBe(2);
    await expect(moveColour(db, { productId, from: null, to: "Blue", qty: 9 })).rejects.toThrow("Only 2");
    const buckets = await colourBuckets(db, productId);
    expect(buckets.find((b) => b.colour === "Red")!.reserved).toBe(2);
    // Stock shows a row per colour.
    const rows = (await stockList(db)).filter((r) => r.productId === productId);
    expect(rows.map((r) => [r.name, r.onHand, r.reserved])).toEqual([
      ["Racket", 2, 0],
      ["Racket · Red", 3, 2],
    ]);
  });

  it("editing a print's colour moves its pieces; deleting it releases that colour's reservations", async () => {
    const { recipeId, productId } = await recipe("Bowl", 2);
    const job = await print(recipeId);
    const j = (await getJob(db, job))!;
    await editFinishedJob(db, job, finishInput(j, { colours: { [j.items[0]!.line.id]: "White" } }));
    expect(await stockOf(productId, "Black")).toBe(0);
    expect(await stockOf(productId, "White")).toBe(2);
    const w = await order(productId, 2, "White");
    expect(await reserved(w.lineId)).toBe(2);
    await deleteJob(db, job);
    expect(await stockOf(productId, "White")).toBe(0);
    expect(await reserved(w.lineId)).toBe(0);
  });

  it("Assemble makes a colour and takes parts in that colour when there are some", async () => {
    const blade = await recipe("Blade", 1);
    const handle = await recipe("Handle", 1);
    await db.update(products).set({ kind: "part", salePriceUsd: null }).where(eq(products.id, blade.productId));
    await db.update(products).set({ kind: "part", salePriceUsd: null }).where(eq(products.id, handle.productId));
    const [racket] = await db
      .insert(products)
      .values({ name: "Racket set", kind: "product", salePriceUsd: 30 })
      .returning();
    await addPart(db, racket!.id, blade.productId, 1);
    await addPart(db, racket!.id, handle.productId, 1);
    await print(blade.recipeId); // Black blade
    await print(blade.recipeId, { filamentId: white }); // White blade
    await print(handle.recipeId, { filamentId: white }); // White handle
    await assemble(db, {
      productId: racket!.id,
      qty: 1,
      assemblyMinutesPerUnit: null,
      assembledOn: "2026-12-28",
      notes: null,
      colour: "White",
    });
    expect(await stockOf(racket!.id, "White")).toBe(1);
    expect(await stockOf(blade.productId, "White")).toBe(0);
    expect(await stockOf(blade.productId, "Black")).toBe(1);
    expect(await stockOf(handle.productId, "White")).toBe(0);
  });
});
