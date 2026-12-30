import { expect, test } from "./test";
import { eq } from "drizzle-orm";
import { printJobs, products, recipeItems, recipes } from "@/db/schema";
import { finishJob, getJob, logCopies, startJob } from "@/server/printing/service";
import { withDb } from "./db";
import { checkPage, costPanel, fillStart, login, pickIn, runningPrint } from "./helpers";
import { setup } from "./seed";
import { syntheticGcode, syntheticPrusaGcode } from "../support/synthetic-gcode";

test.beforeEach(async ({ page }) => {
  await login(page);
});

test("J-01/J-02 golden path on the phone: Start → Finish with untouched time → $0.77, stock in", async ({
  page,
}, info) => {
  const s = await setup(`j01-${info.project.name}`);
  await page.goto("/print");
  await checkPage(page);
  await fillStart(page, { recipe: s.recipe, printer: s.printer, filament: s.filament });
  await expect(costPanel(page)).toContainText(/Job cost\s*\$0\.77/);
  await expect(costPanel(page)).toContainText(/Per piece \(\d+ on the plate\).*\$0\.87/);
  await page.getByRole("button", { name: "Start print" }).click();
  await expect(page.getByRole("heading", { name: "Today" })).toBeVisible();
  await runningPrint(page, s.printer).click();
  await expect(page.getByRole("heading", { name: /Finish print/ })).toBeVisible();
  await checkPage(page);
  await expect(page.getByText(/G-code estimate, not checked/)).toBeVisible();
  await expect(page.getByTestId("live-cost")).toContainText(/Job cost\s*\$0\.77/);
  await page.getByRole("button", { name: "Finish print" }).click();
  await expect(page.getByRole("heading", { name: / ×\d+$/ })).toBeVisible();
  await expect(page.getByRole("region", { name: "Cost" })).toContainText(/Job cost\s*\$0\.77/);
  await expect(page.getByText("Estimated grams").first()).toBeVisible();
  await checkPage(page);
  const [job] = await withDb((db) => db.select().from(printJobs).where(eq(printJobs.machineId, s.printerId)));
  expect(job!.hoursSource).toBe("gcode_estimate");

  // J-02 on the same job's edit form: the chip confirms, typing makes it "entered".
  await page.getByRole("link", { name: "Edit" }).click();
  await page.getByRole("button", { name: "Same as G-code" }).click();
  await expect(page.getByText(/Same as G-code \(confirmed\)/)).toBeVisible();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText(/Print time from G-code estimate → Same as G-code/)).toBeVisible();
  await page.getByRole("link", { name: "Edit" }).click();
  await page.getByLabel("Print time").fill("2");
  await expect(page.getByText(/Entered by you/)).toBeVisible();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText(/Print time from Same as G-code → Entered by you/)).toBeVisible();
});

test("J-03 busy printer: Start shows the busy message and a Finish link", async ({ page }, info) => {
  const s = await setup(`j03-${info.project.name}`);
  const jobId = await withDb((db) =>
    startJob(db, {
      recipeId: s.recipeId,
      machineId: s.printerId,
      filamentId: s.filamentId,
      secondFilamentId: null,
      firstFilamentGrams: null,
    }),
  );
  await page.goto("/print");
  const busy = page.getByRole("status").filter({ hasText: s.printer });
  await expect(busy).toContainText(`Busy: Holder j03-${info.project.name}`);
  await expect(busy.getByRole("link", { name: "Finish this print" })).toHaveAttribute("href", `/print/${jobId}`);
  await expect(page.getByRole("radio", { name: new RegExp(`^${s.printer}`) })).toBeDisabled();
});

test("J-10/J-11 mismatch warnings and a missing machine cost", async ({ page }, info) => {
  const s = await setup(`j10-${info.project.name}`, { model: "Bambu A1", nozzleMm: 0.6, purchaseAmount: null });
  await page.goto("/print");
  await fillStart(page, { recipe: s.recipe, printer: s.printer });
  await expect(page.getByText("The file was sliced for Creality Ender-3 V3 SE, not Bambu A1.")).toBeVisible();
  await expect(page.getByText(/uses a 0.4 mm nozzle/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Set the printer's purchase cost" })).toHaveAttribute(
    "href",
    `/machines/${s.printerId}`,
  );
  await checkPage(page);
});

test("J-09 Adjust stock, weigh the spool: 1014 g on the scale, 280 g empty → 734 g", async ({ page }, info) => {
  const s = await setup(`j09-${info.project.name}`);
  await page.goto("/stock/adjust");
  await pickIn(page, "Item", s.filament);
  await expect(page.getByText(`${s.filament}`).first()).toBeVisible();
  await page.getByLabel("On the scale").fill("1014");
  await page.getByLabel("Empty spool").fill("280");
  await checkPage(page);
  await page.getByRole("button", { name: "Save adjustment" }).click();
  await expect(page.getByText(`${s.filament} set to 734 g (−266 g, weighed)`)).toBeVisible();
});

test("S-01 Start from a .gcode file: saved as a recipe when the print starts; the same file is reused", async ({
  page,
}, info) => {
  const s = await setup(`s01-${info.project.name}`);
  const tag = `s01-${info.project.name}-${Date.now()}`;
  const file = {
    name: `croix-${tag}.gcode`,
    mimeType: "text/x-gcode",
    buffer: Buffer.from(syntheticGcode({ objects: [{ name: `croix-${tag}.stl`, ids: ["1", "2"] }], totalGrams: 20 })),
  };
  await page.goto("/print");
  await page.getByRole("radio", { name: "G-code file" }).check();
  await page.locator('input[type="file"]').setInputFiles(file);
  await expect(page.getByLabel("Recipe name")).toHaveValue(`croix-${tag}`);
  await expect(page.getByTestId("grams-check")).toContainText("The pieces add up to 20 g, the plate uses 20 g.");
  await fillStart(page, { printer: s.printer });
  // Several PLA filaments are in stock, so none is picked for a new file (Joe, Nov 26).
  await expect(page.getByRole("group", { name: "Filament", exact: true }).getByRole("combobox")).toBeVisible();
  await pickIn(page, "Filament", s.filament);
  await checkPage(page);
  await page.getByRole("button", { name: "Save recipe and start print" }).click();
  await expect(page.getByRole("heading", { name: "Today" })).toBeVisible();
  const saved = await withDb((db) =>
    db
      .select()
      .from(recipes)
      .where(eq(recipes.name, `croix-${tag}`)),
  );
  expect(saved).toHaveLength(1);
  const [job] = await withDb((db) => db.select().from(printJobs).where(eq(printJobs.machineId, s.printerId)));
  expect(job!.recipeId).toBe(saved[0]!.id);

  // The identical file again: Start uses the saved recipe and saves no copy.
  await page.goto("/print");
  await page.getByRole("radio", { name: "G-code file" }).check();
  await page.locator('input[type="file"]').setInputFiles(file);
  await expect(page.getByRole("status").filter({ hasText: "Already saved" })).toContainText(`croix-${tag} v1`);
  await expect(page.getByLabel("Recipe name")).toHaveCount(0);
});

test("S-03 a 5-up plate the file can't count: grams per piece follow the pieces; Split evenly (Joe, Dec 3)", async ({
  page,
}, info) => {
  const s = await setup(`s03-${info.project.name}`);
  const tag = `betta-floater_5up-${info.project.name}-${Date.now()}`;
  // PrusaSlicer with "Label objects" off: no object lines, so the file says 1 piece.
  const file = {
    name: `${tag}.gcode`,
    mimeType: "text/x-gcode",
    // A unique line per run: the same bytes on both projects would be "Already saved" (deduped by content).
    buffer: Buffer.from(`${syntheticPrusaGcode({ totalGrams: 55.83 })}\n; ${tag}\n`),
  };
  await page.goto("/print");
  await page.getByRole("radio", { name: "G-code file" }).check();
  await page.locator('input[type="file"]').setInputFiles(file);
  const pieces = page.getByLabel("Pieces on plate");
  const grams = page.getByLabel("Grams per piece");
  const status = page.getByTestId("grams-check");
  await expect(grams).toHaveValue("55.83");
  await pieces.fill("5");
  await expect(grams).toHaveValue("11.166");
  await expect(status).toContainText("The pieces add up to 55.83 g, the plate uses 55.83 g.");

  // The whole plate typed as one piece's grams: named plainly, fixed in one click.
  await grams.fill("55.83");
  await expect(status).toContainText(
    "55.83 g is the whole plate. Grams per piece is for one piece: 55.83 g ÷ 5 = 11.17 g.",
  );
  const save = page.getByRole("button", { name: "Save recipe and start print" });
  await page.getByRole("button", { name: "Split evenly · 11.17 g each" }).click();
  await expect(grams).toHaveValue("11.166");
  await expect(page.getByRole("button", { name: /Split evenly/ })).toHaveCount(0);
  await pieces.fill("4");
  await expect(grams).toHaveValue("13.957");
  await pieces.fill("5");

  // The cost panel fills in once a printer and filament are chosen.
  await expect(page.getByRole("region", { name: "Cost of this print" })).toContainText("Choose a printer and filament");
  await fillStart(page, { printer: s.printer });
  await pickIn(page, "Filament", s.filament);
  await expect(page.getByRole("region", { name: "Cost of this print" })).toContainText(/Job cost\s*\$\d/);
  await expect(page.getByRole("region", { name: "Cost of this print" })).toContainText("Per piece (5 on the plate)");
  await checkPage(page);
  await save.click();
  await expect(page.getByRole("heading", { name: "Today" })).toBeVisible();
  const items = await withDb(async (db) => {
    const [r] = await db.select().from(recipes).where(eq(recipes.name, tag));
    return db.select().from(recipeItems).where(eq(recipeItems.recipeId, r!.id));
  });
  expect(items.map((i) => [Number(i.qtyOnPlate), Number(i.gramsPerPiece)])).toEqual([[5, 11.166]]);
});

test("S-02 a long slicer file name is kept whole as the recipe and product name (Joe, Nov 28)", async ({
  page,
}, info) => {
  const s = await setup(`s02-${info.project.name}`);
  // Joe's real file name is 95 characters; the tag keeps it unique per run (about 130).
  const long = `betta_floater_v3.6_FINAL_V3SE_var0.12-0.20_PLA_200C_bed60_brim5_ow50_seamrear_scarf_flow1.00_${info.project.name}-${Date.now()}`;
  const file = {
    name: `${long}.gcode`,
    mimeType: "text/x-gcode",
    buffer: Buffer.from(syntheticGcode({ objects: [{ name: `${long}.stl`, ids: ["1"] }], totalGrams: 12 })),
  };
  await page.goto("/print");
  await page.getByRole("radio", { name: "G-code file" }).check();
  await page.locator('input[type="file"]').setInputFiles(file);
  await expect(page.getByLabel("Recipe name")).toHaveValue(long);
  await expect(page.getByLabel("New product name")).toHaveValue(long);
  await expect(page.getByLabel("Recipe name")).toHaveAttribute("maxlength", "255");
  await fillStart(page, { printer: s.printer });
  await pickIn(page, "Filament", s.filament);
  await page.screenshot({ path: info.outputPath("start-long-name.png"), fullPage: true });
  await page.getByRole("button", { name: "Save recipe and start print" }).click();
  await expect(page.getByRole("heading", { name: "Today" })).toBeVisible();
  const saved = await withDb((db) => db.select().from(recipes).where(eq(recipes.name, long)));
  expect(saved).toHaveLength(1);
});

test("Prints list: every print with its status; search, filters, Finish and Edit", async ({ page }, info) => {
  const s = await setup(`prints-${info.project.name}`);
  const product = s.recipe.replace(/ · v\d+$/, "");
  const start = () =>
    withDb((db) =>
      startJob(db, {
        recipeId: s.recipeId,
        machineId: s.printerId,
        filamentId: s.filamentId,
        secondFilamentId: null,
        firstFilamentGrams: null,
      }),
    );
  const done = await start();
  await withDb(async (db) => {
    const job = (await getJob(db, done))!;
    await finishJob(db, done, {
      hours: 1.8,
      hoursSource: "gcode_estimate",
      stoppedAtPct: 100,
      powerCut: false,
      failureReason: null,
      good: Object.fromEntries(job.items.map((i) => [i.line.id, i.line.qtyPlanned])),
      weighed: {},
    });
  });
  const running = await start();

  await page.goto(`/prints?q=${encodeURIComponent(product)}`);
  await expect(page.getByRole("heading", { level: 1, name: "Prints" })).toBeVisible();
  await checkPage(page);
  const list = page.locator(':is(table, ul)[aria-label="Prints"]:visible');
  await expect(list).toContainText(`#${running}`);
  await expect(list).toContainText(`#${done}`);
  await expect(list).toContainText("Printing");
  await expect(list).toContainText("Done");
  await expect(list).toContainText(s.printer);

  await page.getByRole("navigation", { name: "Status" }).getByRole("link", { name: /^Done/ }).click();
  await expect(page).toHaveURL(/status=done/);
  await expect(list).toContainText(`#${done}`);
  await expect(list).not.toContainText(`#${running}`);
  // The printer picker shows once there is more than one printer; picking one keeps the status.
  const printers = page.getByRole("combobox", { name: "Printer" });
  if (await printers.count()) {
    await printers.selectOption({ label: s.printer });
    await expect(page).toHaveURL(new RegExp(`printer=${s.printerId}`));
    await expect(page).toHaveURL(/status=done/);
    await expect(list).toContainText(`#${done}`);
  }

  if (info.project.name === "desktop") {
    await page.getByRole("link", { name: `Edit print #${done}` }).click();
    await expect(page).toHaveURL(new RegExp(`/print/${done}\\?edit=1$`));
    await expect(page.getByRole("button", { name: "Save changes" })).toBeVisible();
  } else {
    await list.getByRole("link", { name: new RegExp(`#${done}`) }).click();
    await expect(page).toHaveURL(new RegExp(`/print/${done}$`));
    await expect(page.getByRole("link", { name: "Back to Prints" })).toBeVisible();
    await page.getByRole("link", { name: "Edit" }).click();
    await expect(page.getByRole("button", { name: "Save changes" })).toBeVisible();
  }
  // A running print opens Finish.
  await page.goto(`/prints?q=${encodeURIComponent(product)}&status=printing`);
  await list
    .getByRole("link", { name: new RegExp(`#${running}`) })
    .first()
    .click();
  await expect(page.getByRole("heading", { name: /Finish print/ })).toBeVisible();
});

test("Change a print's product and delete a print (Dec 3)", async ({ page }, info) => {
  const s = await setup(`del-${info.project.name}`);
  const other = await setup(`del2-${info.project.name}`);
  const otherProduct = other.recipe.replace(/ · v\d+$/, "");
  const id = await withDb(async (db) => {
    const job = await startJob(db, {
      recipeId: s.recipeId,
      machineId: s.printerId,
      filamentId: s.filamentId,
      secondFilamentId: null,
      firstFilamentGrams: null,
    });
    const j = (await getJob(db, job))!;
    await finishJob(db, job, {
      hours: 1.8,
      hoursSource: "gcode_estimate",
      stoppedAtPct: 100,
      powerCut: false,
      failureReason: null,
      good: Object.fromEntries(j.items.map((i) => [i.line.id, i.line.qtyPlanned])),
      weighed: {},
    });
    return job;
  });

  await page.goto(`/print/${id}?edit=1`);
  await page.getByRole("combobox", { name: /goes to stock as/ }).selectOption({ label: otherProduct });
  await checkPage(page);
  await page.getByRole("button", { name: "Save changes" }).click();
  // The title names the pieces' colour too (Dec 28): "<product> · <filament colour> ×1".
  await expect(page.getByRole("heading", { level: 1, name: new RegExp(`^${otherProduct}( · .+)? ×1$`) })).toBeVisible();

  await page.getByRole("button", { name: "Delete" }).click();
  const dialog = page.getByRole("dialog", { name: `Delete print #${id}?` });
  await expect(dialog).toContainText(`1 piece of ${otherProduct}`);
  await expect(dialog).toContainText("come out of stock");
  await dialog.getByRole("button", { name: "Delete print" }).click();
  await expect(page).toHaveURL(/\/prints\?deleted=1$/);
  await expect(page.getByRole("status")).toContainText("Print deleted");
  const [row] = await withDb((db) => db.select().from(printJobs).where(eq(printJobs.id, id)));
  expect(row!.deletedAt).not.toBeNull();
});

test("S-04 Product or part on the plate: chosen at Start, kept on the item, pre-filled next time (Joe, Dec 15)", async ({
  page,
}, info) => {
  const s = await setup(`s04-${info.project.name}`);
  const tag = `s04-${info.project.name}-${Date.now()}`;
  const file = {
    name: `tray-${tag}.gcode`,
    mimeType: "text/x-gcode",
    buffer: Buffer.from(syntheticGcode({ objects: [{ name: `tray-${tag}.stl`, ids: ["1"] }], totalGrams: 20 })),
  };
  await page.goto("/print");
  await page.getByRole("radio", { name: "G-code file" }).check();
  await page.locator('input[type="file"]').setInputFiles(file);
  const type = page.getByRole("group", { name: "Type" });
  await expect(type.getByRole("radio", { name: "Product" })).toBeChecked();
  await type.getByRole("radio", { name: "Part" }).check();
  await expect(page.getByLabel("New part name")).toHaveValue(`tray-${tag}`);
  await expect(page.getByText("Not sold. Goes to Parts in stock, for Assemble.")).toBeVisible();
  await fillStart(page, { printer: s.printer });
  await pickIn(page, "Filament", s.filament);
  await checkPage(page);
  await page.screenshot({ path: `test-results/kind-${info.project.name}-start_file.png`, fullPage: true });
  await page.getByRole("button", { name: "Save recipe and start print" }).click();
  await expect(page.getByRole("heading", { name: "Today" })).toBeVisible();
  const [p] = await withDb((db) =>
    db
      .select()
      .from(products)
      .where(eq(products.name, `tray-${tag}`)),
  );
  expect(p!.kind).toBe("part");

  // Next time, from the saved recipe: the type comes from the item; changing it says it's everywhere.
  const [r] = await withDb((db) =>
    db
      .select()
      .from(recipes)
      .where(eq(recipes.name, `tray-${tag}`)),
  );
  await page.goto(`/print?recipe=${r!.id}`);
  const again = page.getByRole("group", { name: "Type" });
  await expect(again.getByRole("radio", { name: "Part" })).toBeChecked();
  await again.getByRole("radio", { name: "Product" }).check();
  await expect(page.getByText(`Makes tray-${tag} a product everywhere: it can be sold.`)).toBeVisible();
  await checkPage(page);
  await page.screenshot({ path: `test-results/kind-${info.project.name}-start_recipe.png`, fullPage: true });
});

test("J-20 Printed on: a print logged later keeps its real start and ends after its print time", async ({
  page,
}, info) => {
  const s = await setup(`j20-${info.project.name}`);
  await page.goto("/print");
  await fillStart(page, { recipe: s.recipe, printer: s.printer, filament: s.filament });
  await page.getByLabel("Printed on").fill("2026-12-20T09:30");
  await page.getByRole("button", { name: "Start print" }).click();
  await expect(page.getByRole("heading", { name: "Today" })).toBeVisible();
  const [job] = await withDb((db) => db.select().from(printJobs).where(eq(printJobs.machineId, s.printerId)));
  expect(job!.startedAt.toISOString()).toBe("2026-12-20T07:30:00.000Z");
  await page.goto(`/print/${job!.id}`);
  await page.getByLabel("Print time").fill("2");
  await page.getByRole("button", { name: "Finish print" }).click();
  await expect(page.getByText(/20 Dec 09:30 → 11:30/)).toBeVisible();
  await checkPage(page);
});

test("J-21 Printed on in the future is refused on the field", async ({ page }, info) => {
  const s = await setup(`j21-${info.project.name}`);
  await page.goto("/print");
  await fillStart(page, { recipe: s.recipe, printer: s.printer, filament: s.filament });
  await page.getByLabel("Printed on").fill("2099-01-01T09:00");
  await page.getByRole("button", { name: "Start print" }).click();
  await expect(page.getByText("Printed on can't be in the future.")).toBeVisible();
  await expect(page.getByLabel("Printed on")).toHaveValue("2099-01-01T09:00");
});

test("J-22 Prints list sends 50 at a time; Show more adds the next 50", async ({ page }, info) => {
  const s = await setup(`j22-${info.project.name}`);
  await withDb(async (db) => {
    const id = await startJob(db, {
      recipeId: s.recipeId,
      machineId: s.printerId,
      filamentId: s.filamentId,
      secondFilamentId: null,
      firstFilamentGrams: null,
    });
    await finishJob(db, id, {
      hours: 0.5,
      hoursSource: "entered",
      stoppedAtPct: 100,
      powerCut: false,
      failureReason: null,
      good: {},
      weighed: {},
    });
    await logCopies(db, id, 50);
  });
  await page.goto("/prints");
  await expect(page.getByText(/^Showing 50 of \d+\. Search finds any print\.$/)).toBeVisible();
  await page.getByRole("link", { name: /^Show \d+ more$/ }).click();
  await expect(page).toHaveURL(/show=100/);
  // The next 50 are in: the caption counts 100, or is gone once every print shows.
  await expect(page.getByText(/^Showing 50 of/)).toHaveCount(0);
  await checkPage(page);
});
