import { mkdirSync } from "node:fs";
import { eq } from "drizzle-orm";
import { expect, test, type Page } from "./test";
import { machines, printJobFilaments, printJobs, stockItems } from "@/db/schema";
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
const HANDLE = [17.5, 1.2, 16.1];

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

test("FS-01 recipe shows the blade's three colours; Joe picks a filament for each, logged in history", async ({
  page,
}) => {
  const s = await racketSetup(`fs01-${test.info().project.name}`);
  await page.goto(`/recipes/${s.recipeId}`);
  const panel = page.getByRole("region", { name: "Filament per colour" });
  await expect(panel).toContainText("The file changes colour 2 times");
  await expect(panel.getByLabel("Grams of part 1")).toHaveValue("29.5");
  await expect(panel.getByLabel("Grams of part 2")).toHaveValue("13.5");
  await expect(panel.getByLabel("Grams of part 3")).toHaveValue("31.5");
  await expect(panel).toContainText("From 2.2 mm");
  await panel.getByLabel("Filament of part 1").selectOption(String(s.black.id));
  await panel.getByLabel("Filament of part 2").selectOption(String(s.wood.id));
  await panel.getByLabel("Filament of part 3").selectOption(String(s.red.id));
  await expect(panel).toContainText(`${s.black.name} 29.5 g · ${s.wood.name} 13.5 g · ${s.red.name} 31.5 g`);
  await checkPage(page);
  await shot(page, "recipe_split");
  await panel.getByRole("button", { name: "Save filaments" }).click();
  await expect(page.getByRole("region", { name: "History" })).toContainText("filament split");
  await expect(panel.getByLabel("Filament of part 2")).toHaveValue(String(s.wood.id));
});

test("FS-02 Start print fills a filament per colour; editing is for this print; three filament lines are saved", async ({
  page,
}) => {
  const s = await racketSetup(`fs02-${test.info().project.name}`);
  await page.goto(`/print?recipe=${s.recipeId}`);
  await page.getByRole("radio", { name: new RegExp(`^${s.printer.name}`) }).check();
  const parts = page.getByRole("group", { name: "Filament per colour" });
  await expect(parts.getByLabel("Grams of part 3")).toHaveValue("31.5");
  await parts.getByLabel("Filament of part 1").selectOption(String(s.black.id));
  await parts.getByLabel("Filament of part 2").selectOption(String(s.wood.id));
  await parts.getByLabel("Filament of part 3").selectOption(String(s.red.id));
  const cost = page.getByRole("region", { name: "Cost of this print" });
  await expect(cost).toContainText("Filament · 74.5 g in 3 parts");
  await checkPage(page);
  await shot(page, "start_split");
  await page.getByRole("button", { name: "Start print" }).click();
  await expect(page.getByRole("heading", { name: "Today" })).toBeVisible();
  const lines = await withDb(async (db) => {
    const [job] = await db.select().from(printJobs).where(eq(printJobs.machineId, s.printer.id));
    return db.select().from(printJobFilaments).where(eq(printJobFilaments.printJobId, job!.id));
  });
  expect(lines.map((l) => [l.filamentId, l.gramsUsed])).toEqual([
    [s.black.id, 29.5],
    [s.wood.id, 13.5],
    [s.red.id, 31.5],
  ]);
});

test("FS-03 importing the handle shows its three colours before anything is saved", async ({ page }) => {
  const tag = `fs03-${test.info().project.name}-${Date.now()}`;
  await page.goto("/recipes/import");
  const text = syntheticColourGcode({ parts: HANDLE, objects: [{ name: `handle-${tag}.stl`, ids: ["1"] }] });
  await page
    .getByLabel("G-code file", { exact: true })
    .setInputFiles({ name: `PP racket handle ${tag}.gcode`, mimeType: "text/x-gcode", buffer: Buffer.from(text) });
  const colours = page.getByRole("list", { name: "Filament per colour" });
  await expect(colours).toContainText("Part 1: 17.5 g");
  await expect(colours).toContainText("Part 2: 1.2 g");
  await expect(colours).toContainText("Part 3: 16.1 g");
  await checkPage(page);
  await shot(page, "import_split");
});
