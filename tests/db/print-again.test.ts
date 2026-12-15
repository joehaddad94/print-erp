import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { machines, printJobs, recipes, stockItems } from "@/db/schema";
import { seed } from "@/db/seed";
import { expenseSchema } from "@/server/expenses/schema";
import { createExpense } from "@/server/expenses/service";
import { getJob, printAgain, startJob } from "@/server/printing/service";
import { importSchema } from "@/server/recipes/schema";
import { importRecipe } from "@/server/recipes/service";
import { putLocal } from "@/server/storage";
import { syntheticColourGcode } from "../support/synthetic-gcode";
import { setupTestDb } from "./helpers";

const { db } = setupTestDb();

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "print-erp-again-"));
  process.env.LOCAL_UPLOAD_DIR = dir;
  delete process.env.BLOB_READ_WRITE_TOKEN;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const BLADE = [29.5, 13.5, 31.5];

async function buyFilament(colour: string) {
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
  const [f] = await db.select().from(stockItems).where(eq(stockItems.color, colour));
  return f!.id;
}

async function imported(name: string, parts: number[], extra: Record<string, unknown> = {}) {
  const text = syntheticColourGcode({ parts, objects: [{ name: `${name}.stl`, ids: ["1"] }] });
  const fileUrl = await putLocal(`${name}.gcode`, new TextEncoder().encode(text));
  const total = Math.round(parts.reduce((s, g) => s + g, 0) * 100) / 100;
  return {
    fileUrl,
    input: importSchema.parse({
      fileUrl,
      fileName: `${name}.gcode`,
      name,
      recipeGroup: null,
      changeNote: null,
      items: [{ productId: null, newProductName: name, objectName: `${name}.stl`, qty: 1, gramsPerPiece: total }],
      ...extra,
    }),
  };
}

/** Every test starts from empty tables: seed, three filaments, the blade imported. */
async function setup() {
  await seed(db);
  const [black, wood, red] = [await buyFilament("Black"), await buyFilament("Wood"), await buyFilament("Red")];
  const printer = (await db.select().from(machines).where(eq(machines.type, "printer")))[0]!.id;
  const blade = await importRecipe(db, (await imported("PP racket blade", BLADE)).input);
  return { black, wood, red, printer, blade: blade.id };
}

describe("Print again (Joe, Dec 15)", () => {
  it("fills Start from the old job: printer, filament per part and the grams it was started with", async () => {
    const { black, wood, red, printer, blade } = await setup();
    const parts = [
      { filamentId: black, grams: 30 },
      { filamentId: wood, grams: 13.5 },
      { filamentId: red, grams: 31.5 },
    ];
    const id = await startJob(db, {
      recipeId: blade,
      machineId: printer,
      filamentId: black,
      secondFilamentId: null,
      firstFilamentGrams: null,
      parts,
    });
    await db
      .update(printJobs)
      .set({ finishedAt: new Date(), hours: 1, hoursSource: "entered", jobCostUsd: 1.23 })
      .where(eq(printJobs.id, id));
    const again = (await printAgain(db, id))!;
    expect(again).toMatchObject({ jobId: id, machineId: printer, recipeId: blade, version: 1, oldVersion: 1 });
    expect(again.parts!.map((p) => [p.filamentId, p.grams])).toEqual(parts.map((p) => [p.filamentId, p.grams]));

    // Starting it is a new job; the old one keeps its cost.
    const before = (await getJob(db, id))!;
    const next = await startJob(db, {
      recipeId: blade,
      machineId: printer,
      filamentId: black,
      secondFilamentId: null,
      firstFilamentGrams: null,
      parts,
    });
    expect(next).not.toBe(id);
    const after = (await getJob(db, id))!;
    expect(after.jobCostUsd).toBe(before.jobCostUsd);
    expect(after.finishedAt).toEqual(before.finishedAt);
  });

  it("a newer recipe version is used, and the old version is reported", async () => {
    const { black, wood, red, printer, blade } = await setup();
    const id = await startJob(db, {
      recipeId: blade,
      machineId: printer,
      filamentId: black,
      secondFilamentId: null,
      firstFilamentGrams: null,
      parts: [
        { filamentId: black, grams: 29.5 },
        { filamentId: wood, grams: 13.5 },
        { filamentId: red, grams: 31.5 },
      ],
    });
    await db
      .update(printJobs)
      .set({ finishedAt: new Date(), hours: 1, hoursSource: "entered" })
      .where(eq(printJobs.id, id));
    const [old] = await db.select().from(recipes).where(eq(recipes.id, blade));
    const v2 = await importRecipe(
      db,
      (await imported("PP racket blade", [20, 10, 30], { recipeGroup: old!.recipeGroup })).input,
    );
    const again = (await printAgain(db, id))!;
    expect(again).toMatchObject({ recipeId: v2.id, version: 2, oldVersion: 1 });
    expect(again.parts!.map((p) => [p.filamentId, p.grams])).toEqual([
      [black, 20],
      [wood, 10],
      [red, 30],
    ]);
  });

  it("a deleted print can't be printed again", async () => {
    await setup();
    expect(await printAgain(db, 999_999)).toBeNull();
  });
});
