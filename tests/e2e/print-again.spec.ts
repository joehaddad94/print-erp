import { mkdirSync } from "node:fs";
import { eq } from "drizzle-orm";
import { expect, test, type Page } from "./test";
import { machines, printJobFilaments, printJobs, recipes, stockItems } from "@/db/schema";
import { startJob } from "@/server/printing/service";
import { expenseSchema } from "@/server/expenses/schema";
import { createExpense } from "@/server/expenses/service";
import { importSchema } from "@/server/recipes/schema";
import { importRecipe } from "@/server/recipes/service";
import { setSetting } from "@/server/settings/service";
import { putLocal } from "@/server/storage";
import { E2E_UPLOAD_DIR } from "../../playwright.config";
import { syntheticColourGcode } from "../support/synthetic-gcode";
import { withDb } from "./db";
import { checkPage, login } from "./helpers";

process.env.LOCAL_UPLOAD_DIR = E2E_UPLOAD_DIR;
delete process.env.BLOB_READ_WRITE_TOKEN;

/** SHOTS=<dir> saves phone and desktop screenshots for the PR (Joe compares them with the prototype). */
const SHOTS = process.env.SHOTS;
async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const project = test.info().project.name === "phone" ? "phone" : "desk";
  await page.screenshot({ path: `${SHOTS}/${project}-${name}.png`, fullPage: true });
}

test.beforeEach(async ({ page }) => {
  await login(page);
});

/** Joe's Racket v1.3 blade (Dec 4): 29.5 g black, 13.5 g wood, 31.5 g red. */
const BLADE = [29.5, 13.5, 31.5];

async function racketSetup(tag: string) {
  return withDb(async (db) => {
    await setSetting(db, "electricity_kwh_price", 0.64);
    const filament = async (colour: string, amount: string) => {
      await createExpense(
        db,
        expenseSchema.parse({
          spentOn: "2026-12-01",
          category: "filament",
          amount,
          currency: "USD",
          newMaterial: "PLA",
          newColor: `${colour} ${tag}`,
          grams: "1000",
        }),
      );
      const [f] = await db
        .select()
        .from(stockItems)
        .where(eq(stockItems.color, `${colour} ${tag}`));
      return { id: f!.id, name: f!.name };
    };
    const black = await filament("Black", "17.50");
    const wood = await filament("Wood", "24");
    const red = await filament("Red", "18");
    const name = `PP racket blade ${tag}`;
    const text = syntheticColourGcode({ parts: BLADE, objects: [{ name: `blade-${tag}.stl`, ids: ["1"] }] });
    const fileUrl = await putLocal(`${tag}.gcode`, new TextEncoder().encode(`${text}; tag ${tag} ${Date.now()}\n`));
    const r = await importRecipe(
      db,
      importSchema.parse({
        fileUrl,
        fileName: `${name}.gcode`,
        name,
        recipeGroup: null,
        changeNote: null,
        items: [{ productId: null, newProductName: name, objectName: null, qty: 1, gramsPerPiece: 74.5 }],
      }),
    );
    const [m] = await db
      .insert(machines)
      .values({
        name: `Printer ${tag}`,
        type: "printer",
        model: "Ender-3 V3 SE",
        nozzleMm: 0.4,
        avgPowerKw: 0.12,
        purchaseAmount: 200,
        expectedLifeHours: 3000,
      })
      .returning();
    return { recipeId: r.id, name, black, wood, red, printer: m! };
  });
}

/** A finished blade print, started with 30 g of black (edited at Start) on its own printer. */
async function printedBlade(tag: string) {
  const s = await racketSetup(tag);
  const jobId = await withDb(async (db) => {
    const id = await startJob(db, {
      recipeId: s.recipeId,
      machineId: s.printer.id,
      filamentId: s.black.id,
      secondFilamentId: null,
      firstFilamentGrams: null,
      parts: [
        { filamentId: s.black.id, grams: 30 },
        { filamentId: s.wood.id, grams: 13.5 },
        { filamentId: s.red.id, grams: 31.5 },
      ],
    });
    await db
      .update(printJobs)
      .set({ finishedAt: new Date(), hours: 1, hoursSource: "entered", jobCostUsd: 2.5 })
      .where(eq(printJobs.id, id));
    return id;
  });
  return { ...s, jobId };
}

test("PA-01 Print again from the Prints list opens Start filled in; starting makes a new print", async ({ page }) => {
  const s = await printedBlade(`pa01-${test.info().project.name}`);
  await page.goto(`/prints?q=%23${s.jobId}`);
  await checkPage(page);
  await shot(page, "prints_again");
  await page.goto(`/print/${s.jobId}`);
  await checkPage(page);
  await shot(page, "print_again-detail");
  await page.getByRole("link", { name: "Print again" }).click();
  await expect(page.getByRole("heading", { name: "Print again", level: 1 })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: `Filled in from print #${s.jobId}` })).toBeVisible();
  await expect(page.getByRole("radio", { name: new RegExp(`^${s.printer.name}`) })).toBeChecked();
  const parts = page.getByRole("group", { name: "Filament per colour" });
  await expect(parts.getByLabel("Grams of part 1")).toHaveValue("30");
  await expect(parts.getByLabel("Filament of part 1")).toHaveValue(String(s.black.id));
  await expect(parts.getByLabel("Filament of part 2")).toHaveValue(String(s.wood.id));
  await expect(parts.getByLabel("Filament of part 3")).toHaveValue(String(s.red.id));
  await expect(page.getByRole("region", { name: "Cost of this print" })).toContainText("75 g in 3 parts");
  await checkPage(page);
  await shot(page, "start_again");
  await page.getByRole("button", { name: "Start print" }).click();
  await expect(page.getByRole("heading", { name: "Today" })).toBeVisible();
  const jobs = await withDb((db) => db.select().from(printJobs).where(eq(printJobs.machineId, s.printer.id)));
  expect(jobs).toHaveLength(2);
  const old = jobs.find((j) => j.id === s.jobId)!;
  expect(old.jobCostUsd).toBe(2.5);
  const fresh = jobs.find((j) => j.id !== s.jobId)!;
  expect(fresh.finishedAt).toBeNull();
  const lines = await withDb((db) =>
    db.select().from(printJobFilaments).where(eq(printJobFilaments.printJobId, fresh.id)),
  );
  expect(lines.map((l) => [l.filamentId, l.gramsUsed])).toEqual([
    [s.black.id, 30],
    [s.wood.id, 13.5],
    [s.red.id, 31.5],
  ]);
});

test("PA-02 a print of an older version is printed again on the current version, with a note", async ({ page }) => {
  const s = await printedBlade(`pa02-${test.info().project.name}`);
  const v2 = await withDb(async (db) => {
    const [r] = await db.select().from(recipes).where(eq(recipes.id, s.recipeId));
    const text = syntheticColourGcode({ parts: [20, 10, 30], objects: [{ name: `blade2.stl`, ids: ["1"] }] });
    const fileUrl = await putLocal(`v2-${r!.id}.gcode`, new TextEncoder().encode(`${text}; v2 ${Date.now()}\n`));
    return importRecipe(
      db,
      importSchema.parse({
        fileUrl,
        fileName: `${s.name} v2.gcode`,
        name: s.name,
        recipeGroup: r!.recipeGroup,
        changeNote: null,
        items: [{ productId: null, newProductName: `${s.name} v2`, objectName: null, qty: 1, gramsPerPiece: 60 }],
      }),
    );
  });
  await page.goto(`/print?again=${s.jobId}`);
  const note = page.getByRole("status").filter({ hasText: `Filled in from print #${s.jobId}` });
  await expect(note).toContainText(`Print #${s.jobId} used v1. This uses the current version, v2`);
  const parts = page.getByRole("group", { name: "Filament per colour" });
  await expect(parts.getByLabel("Grams of part 1")).toHaveValue("20");
  await expect(parts.getByLabel("Filament of part 3")).toHaveValue(String(s.red.id));
  await expect(page.getByRole("group", { name: "Recipe" })).toContainText(`${s.name} · v${v2.version}`);
  await checkPage(page);
  await shot(page, "start_again-newer");
});

test("PA-03 Log again ×3 saves three finished copies in one go", async ({ page }) => {
  const s = await printedBlade(`pa03-${test.info().project.name}`);
  await page.goto(`/print/${s.jobId}`);
  await page.getByRole("button", { name: "Log again" }).click();
  const dialog = page.getByRole("dialog", { name: `Log print #${s.jobId} again` });
  await dialog.getByLabel("How many more times").fill("3");
  await checkPage(page);
  await shot(page, "log_again-dialog");
  await dialog.getByRole("button", { name: "Log them" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Logged 3 more prints" })).toBeVisible();
  await shot(page, "log_again-done");
  const jobs = await withDb((db) => db.select().from(printJobs).where(eq(printJobs.machineId, s.printer.id)));
  expect(jobs).toHaveLength(4);
  expect(jobs.every((j) => j.finishedAt != null && j.jobCostUsd === 2.5)).toBe(true);
});

test("PA-04 Start with 2 plates; Finish logs both when they're already printed", async ({ page }) => {
  const s = await racketSetup(`pa04-${test.info().project.name}`);
  await page.goto(`/print?recipe=${s.recipeId}`);
  await page.getByRole("radio", { name: new RegExp(`^${s.printer.name}`) }).check();
  const parts = page.getByRole("group", { name: "Filament per colour" });
  await parts.getByLabel("Filament of part 1").selectOption(String(s.black.id));
  await parts.getByLabel("Filament of part 2").selectOption(String(s.wood.id));
  await parts.getByLabel("Filament of part 3").selectOption(String(s.red.id));
  await page.getByLabel("Plates").fill("2");
  await checkPage(page);
  await shot(page, "start_plates");
  await page.getByRole("button", { name: "Start print" }).click();
  await expect(page.getByRole("heading", { name: "Today" })).toBeVisible();
  const [job] = await withDb((db) => db.select().from(printJobs).where(eq(printJobs.machineId, s.printer.id)));
  await page.goto(`/print/${job!.id}`);
  await page.getByLabel("All 2 plates are printed. Log the other 1 the same way.").check();
  await checkPage(page);
  await shot(page, "finish_all-plates");
  await page.getByRole("button", { name: "Finish print" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText(s.name);
  const jobs = await withDb((db) => db.select().from(printJobs).where(eq(printJobs.machineId, s.printer.id)));
  expect(jobs).toHaveLength(2);
  expect(jobs.every((j) => j.finishedAt != null)).toBe(true);
});
