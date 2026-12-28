import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { machines, printJobItems, printJobs, recipes, stockItems } from "@/db/schema";
import { and, isNull } from "drizzle-orm";
import { seed } from "@/db/seed";
import { expenseSchema } from "@/server/expenses/schema";
import { createExpense } from "@/server/expenses/service";
import { finishAll, finishJob, getJob, logCopies, platesLeft, printAgain, startJob } from "@/server/printing/service";
import { setSetting } from "@/server/settings/service";
import { onHand } from "@/server/stock/ledger";
import { stockItemOf } from "@/server/stock/items";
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

/** A printer with every cost input, so Finish can work out the cost. */
async function costedPrinter() {
  await setSetting(db, "electricity_kwh_price", 0.64);
  const [m] = await db
    .insert(machines)
    .values({ name: "Costed", type: "printer", avgPowerKw: 0.12, purchaseAmount: 200, expectedLifeHours: 3000 })
    .returning();
  return m!.id;
}

const finishInput = (job: NonNullable<Awaited<ReturnType<typeof getJob>>>, hours = 2) => ({
  hours,
  hoursSource: "entered" as const,
  stoppedAtPct: 100,
  powerCut: false,
  failureReason: null,
  good: Object.fromEntries(job.items.map((i) => [i.line.id, i.line.qtyPlanned])),
  weighed: {},
});

const liveJobs = () => db.select().from(printJobs).where(isNull(printJobs.deletedAt));

describe("Log again ×N and plates (Joe, Dec 15)", () => {
  it("Log again makes N finished copies before the original, moving stock and cost like N Finishes", async () => {
    const { black, wood, red, blade } = await setup();
    const printer = await costedPrinter();
    const parts = [
      { filamentId: black, grams: 29.5 },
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
    await finishJob(db, id, finishInput((await getJob(db, id))!));
    const original = (await getJob(db, id))!;
    const product = original.items[0]!.line.productId;
    const stock = (await stockItemOf(db, product, original.items[0]!.line.color))!;
    const blackBefore = await onHand(db, black);

    const ids = await logCopies(db, id, 3);
    expect(ids).toHaveLength(3);
    expect(await onHand(db, stock)).toBe(4);
    expect(await onHand(db, black)).toBeCloseTo(blackBefore - 3 * 29.5, 5);
    const copies = await Promise.all(ids.map(async (c) => (await getJob(db, c))!));
    for (const c of copies) {
      expect(c.recipeId).toBe(original.recipeId);
      expect(c.jobCostUsd).toBe(original.jobCostUsd);
      expect(c.hours).toBe(2);
      expect(c.filaments.map((f) => [f.line.filamentId, f.line.gramsUsed])).toEqual(
        parts.map((p) => [p.filamentId, p.grams]),
      );
      expect(c.items[0]!.line.qtyGood).toBe(1);
      expect(c.finishedAt!.getTime() - c.startedAt.getTime()).toBe(2 * 3_600_000);
    }
    // Back to back, ending where the original starts: no two overlap.
    expect(copies[0]!.finishedAt!.getTime()).toBe(original.startedAt.getTime());
    expect(copies[1]!.finishedAt!.getTime()).toBe(copies[0]!.startedAt.getTime());
    expect(copies[2]!.finishedAt!.getTime()).toBe(copies[1]!.startedAt.getTime());
    await expect(logCopies(db, id, 0)).rejects.toThrow(/from 1 to 50/);
  });

  it("Start with 3 plates keeps 2 left; Print again carries them on; Finish can log them all", async () => {
    const { black, wood, red, blade } = await setup();
    const printer = await costedPrinter();
    const parts = [
      { filamentId: black, grams: 29.5 },
      { filamentId: wood, grams: 13.5 },
      { filamentId: red, grams: 31.5 },
    ];
    const base = {
      recipeId: blade,
      machineId: printer,
      filamentId: black,
      secondFilamentId: null,
      firstFilamentGrams: null,
      parts,
    };
    const first = await startJob(db, { ...base, plates: 3 });
    expect(platesLeft((await getJob(db, first))!)).toBe(2);
    await finishJob(db, first, finishInput((await getJob(db, first))!));
    expect((await printAgain(db, first))!.platesLeft).toBe(2);

    // Next plate from Print again: the 2 left move to it.
    const second = await startJob(db, { ...base, plates: 2, againOf: first });
    expect(platesLeft((await getJob(db, first))!)).toBe(0);
    expect(platesLeft((await getJob(db, second))!)).toBe(1);

    // It and the last plate were both printed: Finish logs the last one too.
    await finishAll(db, second, finishInput((await getJob(db, second))!));
    expect(platesLeft((await getJob(db, second))!)).toBe(0);
    const jobs = await liveJobs();
    expect(jobs).toHaveLength(3);
    expect(jobs.every((j) => j.finishedAt != null)).toBe(true);
    const good = await db
      .select()
      .from(printJobItems)
      .where(and(isNull(printJobItems.deletedAt)));
    expect(good.reduce((n, l) => n + (l.qtyGood ?? 0), 0)).toBe(3);
  });
});
