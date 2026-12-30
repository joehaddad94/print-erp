import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { machines, stockItems } from "@/db/schema";
import { seed } from "@/db/seed";
import { expenseSchema } from "@/server/expenses/schema";
import { createExpense } from "@/server/expenses/service";
import { editFinishedJob, finishJob, getJob, logCopies, startJob } from "@/server/printing/service";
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
  dir = mkdtempSync(path.join(tmpdir(), "print-erp-start-grams-"));
  process.env.LOCAL_UPLOAD_DIR = dir;
  delete process.env.BLOB_READ_WRITE_TOKEN;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function buy(colour: string) {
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
}

async function recipe(name: string, parts: number[]) {
  const text = syntheticColourGcode({ parts, objects: [{ name: `${name}.stl`, ids: ["1"] }] });
  const fileUrl = await putLocal(`${name}.gcode`, new TextEncoder().encode(text));
  const total = Math.round(parts.reduce((s, g) => s + g, 0) * 100) / 100;
  const r = await importRecipe(
    db,
    importSchema.parse({
      fileUrl,
      fileName: `${name}.gcode`,
      name,
      recipeGroup: null,
      changeNote: null,
      items: [{ productId: null, newProductName: name, objectName: `${name}.stl`, qty: 1, gramsPerPiece: total }],
    }),
  );
  return r.id;
}

async function setup() {
  await seed(db);
  await setSetting(db, "electricity_kwh_price", 0.64);
  await db.update(machines).set({ purchaseAmount: 200, purchaseRateToUsd: 1 });
  const printer = (await db.select().from(machines))[0]!.id;
  return { printer, black: await buy("Black") };
}

const finish = { hours: 1, hoursSource: "entered" as const, stoppedAtPct: 100, powerCut: false, failureReason: null };

/** Audit Dec 30 (H1): grams typed at Start were replaced by the file's grams at Finish on one-filament plates. */
describe("grams typed at Start on a one-filament plate", () => {
  it("Finish uses the typed grams for cost and stock; Edit and Log again keep them", async () => {
    const { printer, black } = await setup();
    const r = await recipe("Betta floater", [55.83]);
    const id = await startJob(db, {
      recipeId: r,
      machineId: printer,
      filamentId: black,
      secondFilamentId: null,
      firstFilamentGrams: null,
      parts: [{ filamentId: black, grams: 300 }],
    });
    const done = await finishJob(db, id, { ...finish, good: {}, weighed: {} });
    expect(done.complete && done.filaments[0]!.grams).toBe(300);
    expect(await onHand(db, black)).toBeCloseTo(700, 6);

    // Stopped early: the typed grams × the %.
    const line = (await getJob(db, id))!.items[0]!.line.id;
    await editFinishedJob(db, id, { ...finish, stoppedAtPct: 50, good: { [line]: 1 }, weighed: {} });
    expect((await getJob(db, id))!.filaments[0]!.line.gramsUsed).toBe(150);
    expect(await onHand(db, black)).toBeCloseTo(850, 6);

    await logCopies(db, id, 1);
    expect(await onHand(db, black)).toBeCloseTo(700, 6);
  });

  it("every part of a colour-change plate on the same filament: the typed total is used", async () => {
    const { printer, black } = await setup();
    const r = await recipe("Blade", [30, 10, 20]);
    const id = await startJob(db, {
      recipeId: r,
      machineId: printer,
      filamentId: black,
      secondFilamentId: null,
      firstFilamentGrams: null,
      parts: [
        { filamentId: black, grams: 40 },
        { filamentId: black, grams: 10 },
        { filamentId: black, grams: 20 },
      ],
    });
    await finishJob(db, id, { ...finish, good: {}, weighed: {} });
    expect((await getJob(db, id))!.filaments.map((f) => f.line.gramsUsed)).toEqual([70]);
  });

  it("grams left as in the file are unchanged", async () => {
    const { printer, black } = await setup();
    const r = await recipe("Croix", [20]);
    const id = await startJob(db, {
      recipeId: r,
      machineId: printer,
      filamentId: black,
      secondFilamentId: null,
      firstFilamentGrams: null,
    });
    await finishJob(db, id, { ...finish, good: {}, weighed: {} });
    expect((await getJob(db, id))!.filaments[0]!.line.gramsUsed).toBe(20);
  });
});
