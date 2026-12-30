import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { machines, stockItems, stockMovements } from "@/db/schema";
import { seed } from "@/db/seed";
import { expenseSchema } from "@/server/expenses/schema";
import { createExpense } from "@/server/expenses/service";
import { finishJob, getJob, PrintError, startJob } from "@/server/printing/service";
import { setSetting } from "@/server/settings/service";
import { importSchema } from "@/server/recipes/schema";
import { importRecipe } from "@/server/recipes/service";
import { putLocal } from "@/server/storage";
import { syntheticColourGcode } from "../support/synthetic-gcode";
import { setupTestDb } from "./helpers";

const { db } = setupTestDb();

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "print-erp-printed-on-"));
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
  const text = syntheticColourGcode({ parts: [20], objects: [{ name: "Croix.stl", ids: ["1"] }] });
  const fileUrl = await putLocal("Croix.gcode", new TextEncoder().encode(text));
  const recipeId = (
    await importRecipe(
      db,
      importSchema.parse({
        fileUrl,
        fileName: "Croix.gcode",
        name: "Croix",
        recipeGroup: null,
        changeNote: null,
        items: [{ productId: null, newProductName: "Croix", objectName: "Croix.stl", qty: 1, gramsPerPiece: 20 }],
      }),
    )
  ).id;
  const base = { recipeId, machineId: printer, filamentId: black, secondFilamentId: null, firstFilamentGrams: null };
  return { base };
}

const fin = { hours: 2, hoursSource: "entered" as const, stoppedAtPct: 100, powerCut: false, failureReason: null };

describe("Printed on at Start (Joe, Dec 30)", () => {
  it("a print logged later starts then and ends after its print time; stock is dated the same", async () => {
    const { base } = await setup();
    const now = new Date("2026-12-30T15:00:00Z");
    const printedOn = new Date("2026-12-28T08:15:00Z");
    const id = await startJob(db, { ...base, printedOn }, now);
    await finishJob(db, id, { ...fin, good: {}, weighed: {} }, now);
    const job = (await getJob(db, id))!;
    expect(job.startedAt.toISOString()).toBe("2026-12-28T08:15:00.000Z");
    expect(job.finishedAt!.toISOString()).toBe("2026-12-28T10:15:00.000Z");
    const moves = await db
      .select({ at: stockMovements.movedAt })
      .from(stockMovements)
      .where(and(eq(stockMovements.printJobId, id), isNull(stockMovements.deletedAt)));
    expect(moves.length).toBe(2);
    for (const m of moves) expect(m.at.toISOString()).toBe("2026-12-28T10:15:00.000Z");
  });

  it("a start that would end after now is finished now", async () => {
    const { base } = await setup();
    const now = new Date("2026-12-30T15:00:00Z");
    const id = await startJob(db, { ...base, printedOn: new Date("2026-12-30T14:00:00Z") }, now);
    await finishJob(db, id, { ...fin, good: {}, weighed: {} }, now);
    expect((await getJob(db, id))!.finishedAt!.toISOString()).toBe(now.toISOString());
  });

  it("left empty: unchanged, start and finish are when they're pressed", async () => {
    const { base } = await setup();
    const t0 = new Date("2026-12-30T10:00:00Z");
    const id = await startJob(db, base, t0);
    await finishJob(db, id, { ...fin, good: {}, weighed: {} }, new Date("2026-12-30T12:30:00Z"));
    const job = (await getJob(db, id))!;
    expect(job.startedAt.toISOString()).toBe(t0.toISOString());
    expect(job.finishedAt!.toISOString()).toBe("2026-12-30T12:30:00.000Z");
  });

  it("the future is refused on the field", async () => {
    const { base } = await setup();
    const now = new Date("2026-12-30T15:00:00Z");
    const err = await startJob(db, { ...base, printedOn: new Date("2026-12-31T09:00:00Z") }, now).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(PrintError);
    expect((err as PrintError).field).toBe("printedOn");
  });
});
