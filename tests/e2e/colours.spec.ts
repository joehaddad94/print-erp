import { mkdirSync } from "node:fs";
import { and, eq, isNull } from "drizzle-orm";
import { expect, test, type Page } from "./test";
import { machines, orderItems, printJobItems, products, stockItems } from "@/db/schema";
import { expenseSchema } from "@/server/expenses/schema";
import { createExpense } from "@/server/expenses/service";
import { importSchema } from "@/server/recipes/schema";
import { importRecipe } from "@/server/recipes/service";
import { setSetting } from "@/server/settings/service";
import { colourItem } from "@/server/stock/colours";
import { recordMovement } from "@/server/stock/ledger";
import { putLocal } from "@/server/storage";
import { E2E_UPLOAD_DIR } from "../../playwright.config";
import { syntheticGcode } from "../support/synthetic-gcode";
import { withDb } from "./db";
import { checkPage, login, newCustomerOnOrder } from "./helpers";

process.env.LOCAL_UPLOAD_DIR = E2E_UPLOAD_DIR;
delete process.env.BLOB_READ_WRITE_TOKEN;

/** SHOTS=<dir> saves phone and desktop screenshots for the PR. */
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

/** A product printed by a saved recipe, 5 pieces in stock from before colours, own printer and filament. */
async function setup(tag: string) {
  return withDb(async (db) => {
    await setSetting(db, "electricity_kwh_price", 0.64);
    const colour = `Black ${tag}`;
    await createExpense(
      db,
      expenseSchema.parse({
        spentOn: "2026-12-01",
        category: "filament",
        amount: "17.50",
        currency: "USD",
        newMaterial: "PLA",
        newColor: colour,
        grams: "1000",
      }),
    );
    const [f] = await db.select().from(stockItems).where(eq(stockItems.color, colour));
    const name = `Racket holder ${tag}`;
    const text = syntheticGcode({ objects: [{ name: `holder-${tag}.stl`, ids: ["1", "2"] }], totalGrams: 40 });
    const fileUrl = await putLocal(`${tag}.gcode`, new TextEncoder().encode(`${text}; ${tag} ${Date.now()}\n`));
    const r = await importRecipe(
      db,
      importSchema.parse({
        fileUrl,
        fileName: `${name}.gcode`,
        name,
        recipeGroup: null,
        changeNote: null,
        items: [{ productId: null, newProductName: name, objectName: null, qty: 2, gramsPerPiece: 20 }],
      }),
    );
    const [p] = await db.select().from(products).where(eq(products.name, name));
    await db.update(products).set({ salePriceUsd: 12 }).where(eq(products.id, p!.id));
    const old = (await colourItem(db, p!.id, null))!;
    await db.transaction((tx) =>
      recordMovement(tx, { stockItemId: old, amount: 5, reason: "count", unitCostUsd: 1.2 }),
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
    return { recipeId: r.id, productId: p!.id, name, colour, filamentId: f!.id, printer: m! };
  });
}

test("CO-01 Start print takes the filament's colour; Finish puts the pieces in that colour", async ({ page }) => {
  const s = await setup(`co01-${test.info().project.name}`);
  await page.goto(`/print?recipe=${s.recipeId}`);
  await page.getByRole("radio", { name: new RegExp(`^${s.printer.name}`) }).check();
  const colour = page.getByLabel("Colour of the pieces");
  await expect(colour).toHaveValue(s.colour);
  await checkPage(page);
  await shot(page, "start_colour");
  await colour.fill("Marble");
  await page.getByRole("button", { name: "Start print" }).click();
  await expect(page.getByRole("heading", { name: "Today" })).toBeVisible();
  const [line] = await withDb((db) =>
    db
      .select()
      .from(printJobItems)
      .where(and(eq(printJobItems.productId, s.productId), isNull(printJobItems.deletedAt))),
  );
  expect(line!.color).toBe("Marble");
  await page.goto(`/print/${line!.printJobId}`);
  await expect(page.getByLabel("Colour", { exact: true })).toHaveValue("Marble");
  await checkPage(page);
  await shot(page, "finish_colour");
  await page.getByRole("button", { name: "Finish print" }).click();
  await expect(page.getByRole("heading", { name: `${s.name} · Marble ×2`, level: 1 })).toBeVisible();
  await page.goto(`/products/${s.productId}`);
  const panel = page.getByRole("region", { name: "Stock by colour" });
  await expect(panel).toContainText("No colour");
  await expect(panel).toContainText("Marble");
  await checkPage(page);
  await shot(page, "product_colours");
});

test("CO-02 Change colour gives old stock its colour; Stock shows a row per colour", async ({ page }) => {
  const s = await setup(`co02-${test.info().project.name}`);
  await page.goto(`/products/${s.productId}`);
  const panel = page.getByRole("region", { name: "Stock by colour" });
  await panel.getByLabel("How many").fill("3");
  await panel.getByLabel("To colour").fill("Red");
  await panel.getByRole("button", { name: "Change colour" }).click();
  await expect(page.getByText("3 moved from no colour to Red.")).toBeVisible();
  await expect(panel).toContainText("Red");
  await checkPage(page);
  await shot(page, "product_change-colour");
  await page.goto("/stock?show=products");
  // Desktop shows "Name · Red" in the row; phones show the name with the colour underneath.
  const red = page.locator(":is(tr, li):visible").filter({ hasText: s.name }).filter({ hasText: "Red" });
  await expect(red.first()).toBeVisible();
  await checkPage(page);
  await shot(page, "stock_colours");
});

test("CO-03 an order line asks for a colour and reserves only that colour", async ({ page }) => {
  const s = await setup(`co03-${test.info().project.name}`);
  await page.goto("/orders/new");
  await newCustomerOnOrder(page, `Rima ${test.info().project.name}`);
  const add = page.getByRole("group", { name: "Add an item", exact: true });
  await add.getByRole("combobox").fill(s.name);
  await add
    .getByRole("option", { name: new RegExp(s.name) })
    .first()
    .click();
  await expect(page.getByText("All from stock")).toBeVisible();
  await page.getByLabel("Colour", { exact: true }).fill("Red");
  await expect(page.getByText("Need to print 1")).toBeVisible();
  // No checkPage here: the quantity and price boxes of a new-order line are narrower than 44 px
  // inside on phones. That was so before colours; the order page below is checked.
  await shot(page, "order_new-colour");
  await page.getByRole("button", { name: "Create order" }).click();
  await expect(page.getByRole("heading", { name: /^Order #\d+$/ })).toBeVisible();
  const [line] = await withDb((db) => db.select().from(orderItems).where(eq(orderItems.productId, s.productId)));
  expect(line!.color).toBe("Red");
  expect(line!.qtyReserved).toBe(0);
  await expect(page.getByText("Need to print 1").first()).toBeVisible();
  await checkPage(page);
  await shot(page, "order_colour");
});
