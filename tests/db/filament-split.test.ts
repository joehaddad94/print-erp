import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { editLog, machines, printJobFilaments, recipes, stockItems } from "@/db/schema";
import { seed } from "@/db/seed";
import { expenseSchema } from "@/server/expenses/schema";
import { createExpense } from "@/server/expenses/service";
import { getJob, startJob, startJobFromFile, startOptions } from "@/server/printing/service";
import { importSchema } from "@/server/recipes/schema";
import { getRecipe, importRecipe, saveFilamentSplit, splitOf, updateOverrides } from "@/server/recipes/service";
import { putLocal } from "@/server/storage";
import { syntheticColourGcode } from "../support/synthetic-gcode";
import { setupTestDb } from "./helpers";

const { db } = setupTestDb();

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "print-erp-split-"));
  process.env.LOCAL_UPLOAD_DIR = dir;
  delete process.env.BLOB_READ_WRITE_TOKEN;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const BLADE = [29.5, 13.5, 31.5];
const HANDLE = [17.5, 1.2, 16.1];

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

describe("filament per colour (Joe, Dec 4)", () => {
  it("import keeps the file's colour changes; no filament is chosen yet", async () => {
    const { blade } = await setup();
    const r = { id: blade };
    const saved = (await getRecipe(db, r.id))!;
    expect(saved.colourChanges!.map((c) => c.grams)).toEqual(BLADE);
    expect(saved.filamentSplit).toBeNull();
    expect(splitOf(saved).map((l) => [l.grams, l.filamentId])).toEqual(BLADE.map((g) => [g, null]));
    const opts = await startOptions(db);
    expect(opts.recipes.find((x) => x.id === r.id)!.split).toHaveLength(3);
  });

  it("Start with a filament per part: one job line per filament, and the recipe keeps the choice", async () => {
    const { black, wood, red, printer } = await setup();
    const id = await startJob(db, {
      recipeId: (await db.select().from(recipes).where(eq(recipes.name, "PP racket blade")))[0]!.id,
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
    const lines = await db.select().from(printJobFilaments).where(eq(printJobFilaments.printJobId, id));
    expect(lines.map((l) => [l.filamentId, l.gramsUsed, l.gramsSource])).toEqual([
      [black, 29.5, "recipe_estimate"],
      [wood, 13.5, "recipe_estimate"],
      [red, 31.5, "recipe_estimate"],
    ]);
    expect((await getJob(db, id))!.filaments).toHaveLength(3);
    const [r] = await db.select().from(recipes).where(eq(recipes.name, "PP racket blade"));
    const after = (await getRecipe(db, r!.id))!;
    expect(after.filamentSplit!.map((l) => l.filamentId)).toEqual([black, wood, red]);
    const [log] = await db
      .select()
      .from(editLog)
      .where(and(eq(editLog.rowId, r!.id), eq(editLog.field, "filament_split")));
    expect(log!.reason).toBe("Filaments chosen at Start print");
  });

  it("editing the split on the recipe is logged; new grams become the plate's grams", async () => {
    const { black, wood, red } = await setup();
    const [r] = await db.select().from(recipes).where(eq(recipes.name, "PP racket blade"));
    const { changed } = await saveFilamentSplit(
      db,
      r!.id,
      [
        { grams: 30, filamentId: black },
        { grams: 13.5, filamentId: wood },
        { grams: 31.5, filamentId: red },
      ],
      { userId: undefined },
    );
    expect(changed.sort()).toEqual(["filamentSplit", "gramsOverride"]);
    const after = (await getRecipe(db, r!.id))!;
    expect(after.gramsOverride).toBe(75);
    // Actual grams typed later move every part in proportion.
    await updateOverrides(db, r!.id, {
      gramsOverride: 150,
      wasteAllowancePctOverride: null,
      labourMinutes: null,
      stepsAndTips: null,
    });
    expect(splitOf((await getRecipe(db, r!.id))!).map((l) => l.grams)).toEqual([60, 27, 63]);
  });

  it("a deleted or non-filament item can't be chosen", async () => {
    await setup();
    const [r] = await db.select().from(recipes).where(eq(recipes.name, "PP racket blade"));
    await expect(saveFilamentSplit(db, r!.id, [{ grams: 10, filamentId: 999_999 }])).rejects.toThrow(/deleted/);
  });

  it("Start from a file: the handle's wood (twice) is added up; the new recipe keeps the filaments", async () => {
    const { black, wood } = await setup();
    const { input } = await imported("PP racket handle", HANDLE, {
      filamentSplit: [
        { grams: 17.5, filamentId: wood, fromZ: null },
        { grams: 1.2, filamentId: black, fromZ: 2.2 },
        { grams: 16.1, filamentId: wood, fromZ: 4.2 },
      ],
    });
    const m = { id: (await db.select().from(machines).where(eq(machines.type, "printer")))[0]!.id };
    const { jobId, recipeId } = await startJobFromFile(db, {
      recipe: input,
      start: {
        machineId: m!.id,
        filamentId: wood,
        secondFilamentId: null,
        firstFilamentGrams: null,
        parts: [
          { filamentId: wood, grams: 17.5 },
          { filamentId: black, grams: 1.2 },
          { filamentId: wood, grams: 16.1 },
        ],
      },
    });
    const lines = await db.select().from(printJobFilaments).where(eq(printJobFilaments.printJobId, jobId));
    expect(lines.map((l) => [l.filamentId, l.gramsUsed])).toEqual([
      [wood, 33.6],
      [black, 1.2],
    ]);
    const r = (await getRecipe(db, recipeId))!;
    expect(r.filamentSplit!.map((l) => [l.grams, l.filamentId])).toEqual([
      [17.5, wood],
      [1.2, black],
      [16.1, wood],
    ]);
  });

  it("grams changed at Start apply to that print only and count as an override", async () => {
    const { black, wood, printer } = await setup();
    const handle = await importRecipe(db, (await imported("PP racket handle", HANDLE)).input);
    await saveFilamentSplit(db, handle.id, [
      { grams: 17.5, filamentId: wood },
      { grams: 1.2, filamentId: black },
      { grams: 16.1, filamentId: wood },
    ]);
    const r = { id: handle.id };
    const m = { id: printer };
    const id = await startJob(db, {
      recipeId: r!.id,
      machineId: m!.id,
      filamentId: wood,
      secondFilamentId: null,
      firstFilamentGrams: null,
      parts: [
        { filamentId: wood, grams: 18 },
        { filamentId: black, grams: 1.2 },
        { filamentId: wood, grams: 16.1 },
      ],
    });
    const lines = await db.select().from(printJobFilaments).where(eq(printJobFilaments.printJobId, id));
    expect(lines.map((l) => [l.gramsUsed, l.gramsSource])).toEqual([
      [34.1, "override"],
      [1.2, "override"],
    ]);
    expect((await getRecipe(db, r!.id))!.filamentSplit!.map((l) => l.grams)).toEqual(HANDLE);
  });

  it("a recipe saved before Dec 4 reads its colour changes from the file once", async () => {
    await setup();
    const handle = await importRecipe(db, (await imported("PP racket handle", HANDLE)).input);
    const r = { id: handle.id };
    await db.update(recipes).set({ colourChanges: null }).where(eq(recipes.id, r!.id));
    expect((await getRecipe(db, r!.id))!.colourChanges!.map((c) => c.grams)).toEqual(HANDLE);
    const [again] = await db.select().from(recipes).where(eq(recipes.id, r!.id));
    expect(again!.colourChanges).toHaveLength(3);
  });
});
