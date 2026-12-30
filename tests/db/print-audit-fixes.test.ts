import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { machines, printJobs, products, stockItems } from "@/db/schema";
import { seed } from "@/db/seed";
import { expenseSchema } from "@/server/expenses/schema";
import { createExpense } from "@/server/expenses/service";
import {
  editFinishedJob,
  finishAll,
  finishJob,
  getJob,
  listJobs,
  PrintError,
  startJob,
} from "@/server/printing/service";
import { printHistory } from "@/server/printing/history";
import { setSetting } from "@/server/settings/service";
import { onHand } from "@/server/stock/ledger";
import { importSchema } from "@/server/recipes/schema";
import { importRecipe } from "@/server/recipes/service";
import { putLocal } from "@/server/storage";
import { syntheticColourGcode } from "../support/synthetic-gcode";
import { setupTestDb } from "./helpers";

const { db } = setupTestDb();

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "print-erp-audit-fixes-"));
  process.env.LOCAL_UPLOAD_DIR = dir;
  delete process.env.BLOB_READ_WRITE_TOKEN;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function setup() {
  await seed(db);
  await setSetting(db, "electricity_kwh_price", 0.64);
  await db.update(machines).set({ purchaseAmount: 200, purchaseRateToUsd: 1 });
  const printer = (await db.select().from(machines))[0]!.id;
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
  const black = (await db.select().from(stockItems).where(eq(stockItems.color, "Black")))[0]!.id;
  const recipe = async (name: string) => {
    const text = syntheticColourGcode({ parts: [20], objects: [{ name: `${name}.stl`, ids: ["1"] }] });
    const fileUrl = await putLocal(`${name}.gcode`, new TextEncoder().encode(text));
    return (
      await importRecipe(
        db,
        importSchema.parse({
          fileUrl,
          fileName: `${name}.gcode`,
          name,
          recipeGroup: null,
          changeNote: null,
          items: [{ productId: null, newProductName: name, objectName: `${name}.stl`, qty: 4, gramsPerPiece: 5 }],
        }),
      )
    ).id;
  };
  const start = (recipeId: number, plates?: number) =>
    startJob(db, {
      recipeId,
      machineId: printer,
      filamentId: black,
      secondFilamentId: null,
      firstFilamentGrams: null,
      plates,
    });
  return { black, recipe, start };
}

const fin = (good: Record<number, number> = {}) => ({
  hours: 1,
  hoursSource: "entered" as const,
  stoppedAtPct: 100,
  powerCut: false,
  failureReason: null,
  good,
  weighed: {},
});

describe("prints audit fixes (Dec 30)", () => {
  it("good pieces above the plate are refused on that field, at Finish and at Edit", async () => {
    const { recipe, start } = await setup();
    const id = await start(await recipe("Croix"));
    const line = (await getJob(db, id))!.items[0]!.line.id;
    const err = await finishJob(db, id, fin({ [line]: 5 })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PrintError);
    expect((err as PrintError).field).toBe(`good-${line}`);
    expect((await getJob(db, id))!.finishedAt).toBeNull();
    await finishJob(db, id, fin({ [line]: 4 }));
    await expect(editFinishedJob(db, id, fin({ [line]: 6 }))).rejects.toThrow("Only 4");
  });

  it("an edit of the plate line alone shows on the print's history and Edited marker", async () => {
    const { recipe, start } = await setup();
    const id = await start(await recipe("Croix"));
    await recipe("Cross");
    const cross = (await db.select().from(products).where(eq(products.name, "Cross")))[0]!.id;
    await finishJob(db, id, fin());
    const line = (await getJob(db, id))!.items[0]!.line.id;
    await editFinishedJob(db, id, { ...fin(), products: { [line]: cross }, colours: { [line]: "Blue" } });
    const h = await printHistory(db, (await getJob(db, id))!);
    expect(h.map((e) => [e.label, e.from, e.to])).toEqual(
      expect.arrayContaining([
        ["Product", "Croix", "Cross"],
        ["Colour", "Black", "Blue"],
      ]),
    );
    expect((await listJobs(db)).find((j) => j.id === id)!.editedAt).toBeInstanceOf(Date);
  });

  it("Finish with every plate printed saves all or nothing", async () => {
    const { black, recipe, start } = await setup();
    const r = await recipe("Floater");
    const id = await start(r, 3);
    const before = await onHand(db, black);
    // Make logging the copies fail after Finish has run: the product is gone by then.
    const productId = (await getJob(db, id))!.items[0]!.line.productId;
    await db.update(products).set({ deletedAt: new Date() }).where(eq(products.id, productId));
    await expect(finishAll(db, id, fin())).rejects.toThrow("was deleted");
    expect((await getJob(db, id))!.finishedAt).toBeNull();
    expect(await db.select().from(printJobs)).toHaveLength(1);
    expect(await onHand(db, black)).toBe(before);
    // With the product back, the same Finish logs the print and both plates left.
    await db.update(products).set({ deletedAt: null }).where(eq(products.id, productId));
    await finishAll(db, id, fin());
    expect(await db.select().from(printJobs)).toHaveLength(3);
    expect(await onHand(db, black)).toBeCloseTo(before - 60, 6);
  });
});

describe("stopped early on a colour-change plate (Joe, Dec 30)", () => {
  it("charges the colours in print order, and Edit keeps doing so", async () => {
    await seed(db);
    await setSetting(db, "electricity_kwh_price", 0.64);
    await db.update(machines).set({ purchaseAmount: 200, purchaseRateToUsd: 1 });
    const printer = (await db.select().from(machines))[0]!.id;
    const buy = async (colour: string) => {
      await createExpense(
        db,
        expenseSchema.parse({
          spentOn: "2026-12-01",
          category: "filament",
          amount: "20",
          currency: "USD",
          grams: "1000",
          newMaterial: "PLA",
          newColor: colour,
        }),
      );
      return (await db.select().from(stockItems).where(eq(stockItems.color, colour)))[0]!.id;
    };
    const [black, red] = [await buy("Black"), await buy("Red")];
    const text = syntheticColourGcode({ parts: [29.5, 13.5, 31.5], objects: [{ name: "Blade.stl", ids: ["1"] }] });
    const fileUrl = await putLocal("Blade.gcode", new TextEncoder().encode(text));
    const recipeId = (
      await importRecipe(
        db,
        importSchema.parse({
          fileUrl,
          fileName: "Blade.gcode",
          name: "Blade",
          recipeGroup: null,
          changeNote: null,
          items: [{ productId: null, newProductName: "Blade", objectName: "Blade.stl", qty: 1, gramsPerPiece: 74.5 }],
        }),
      )
    ).id;
    const id = await startJob(db, {
      recipeId,
      machineId: printer,
      filamentId: black,
      secondFilamentId: null,
      firstFilamentGrams: null,
      parts: [
        { filamentId: black, grams: 29.5 },
        { filamentId: red, grams: 13.5 },
        { filamentId: black, grams: 31.5 },
      ],
    });
    const line = (await getJob(db, id))!.items[0]!.line.id;
    await finishJob(db, id, { ...fin({ [line]: 0 }), stoppedAtPct: 40 });
    const used = async () =>
      Object.fromEntries((await getJob(db, id))!.filaments.map((f) => [f.line.filamentId, f.line.gramsUsed]));
    expect((await used())[black]).toBeCloseTo(29.5, 2);
    expect((await used())[red]).toBeCloseTo(0.3, 2);
    expect(await onHand(db, red)).toBeCloseTo(999.7, 2);
    await editFinishedJob(db, id, { ...fin({ [line]: 0 }), stoppedAtPct: 80 });
    expect((await used())[red]).toBeCloseTo(13.5, 2);
    expect((await used())[black]).toBeCloseTo(74.5 * 0.8 - 13.5, 2);
  });
});

describe("changing a print's filament in Edit (Dec 30)", () => {
  it("moves the grams to the right filament at its price when the print started, and logs it", async () => {
    const { black, recipe, start } = await setup();
    await createExpense(
      db,
      expenseSchema.parse({
        spentOn: "2026-12-01",
        category: "filament",
        amount: "30",
        currency: "USD",
        grams: "1000",
        newMaterial: "PLA",
        newColor: "Red",
      }),
    );
    const red = (await db.select().from(stockItems).where(eq(stockItems.color, "Red")))[0]!.id;
    const id = await start(await recipe("Croix"));
    await finishJob(db, id, fin());
    const before = (await getJob(db, id))!;
    const line = before.filaments[0]!.line.id;
    await editFinishedJob(db, id, { ...fin(), filaments: { [line]: red } });
    const after = (await getJob(db, id))!;
    expect(after.filaments[0]!.line.filamentId).toBe(red);
    expect(after.filaments[0]!.line.costPerGramUsd).toBeCloseTo(0.03, 6);
    expect(await onHand(db, black)).toBeCloseTo(1000, 6);
    expect(await onHand(db, red)).toBeCloseTo(980, 6);
    expect(after.jobCostUsd!).toBeGreaterThan(before.jobCostUsd!);
    const h = await printHistory(db, after);
    expect(h.map((e) => [e.label, e.from, e.to])).toContainEqual(["Filament", "PLA Black", "PLA Red"]);
  });

  it("a filament already on another line of the print is refused on the field", async () => {
    const { black } = await setup();
    await createExpense(
      db,
      expenseSchema.parse({
        spentOn: "2026-12-01",
        category: "filament",
        amount: "20",
        currency: "USD",
        grams: "1000",
        newMaterial: "PLA",
        newColor: "Red",
      }),
    );
    const red = (await db.select().from(stockItems).where(eq(stockItems.color, "Red")))[0]!.id;
    const printer = (await db.select().from(machines))[0]!.id;
    const text = syntheticColourGcode({ parts: [10, 10], objects: [{ name: "Two.stl", ids: ["1"] }] });
    const fileUrl = await putLocal("Two.gcode", new TextEncoder().encode(text));
    const recipeId = (
      await importRecipe(
        db,
        importSchema.parse({
          fileUrl,
          fileName: "Two.gcode",
          name: "Two",
          recipeGroup: null,
          changeNote: null,
          items: [{ productId: null, newProductName: "Two", objectName: "Two.stl", qty: 1, gramsPerPiece: 20 }],
        }),
      )
    ).id;
    const id = await startJob(db, {
      recipeId,
      machineId: printer,
      filamentId: black,
      secondFilamentId: null,
      firstFilamentGrams: null,
      parts: [
        { filamentId: black, grams: 10 },
        { filamentId: red, grams: 10 },
      ],
    });
    await finishJob(db, id, fin());
    const [first] = (await getJob(db, id))!.filaments;
    const err = await editFinishedJob(db, id, { ...fin(), filaments: { [first!.line.id]: red } }).catch(
      (e: unknown) => e,
    );
    expect((err as PrintError).field).toBe(`filament-${first!.line.id}`);
  });
});
