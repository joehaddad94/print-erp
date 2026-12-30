import { mkdirSync } from "node:fs";
import { machines } from "@/db/schema";
import { expect, test, type Page } from "./test";
import { withDb } from "./db";
import { checkPage, confirmAction, login } from "./helpers";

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

test("Dec 30: buy a machine part on an invoice, see it in Stock, fit it to a machine, undo", async ({ page }) => {
  const tag = `${test.info().project.name}-${Date.now() % 100000}`;
  const part = `Nozzle 0.4 ${tag}`;
  const printer = `Ender ${tag}`;
  await withDb((db) =>
    db.insert(machines).values({ name: printer, type: "printer", purchaseAmount: 200, expectedLifeHours: 3000 }),
  );

  // Add purchase: + New stock item → Machine part.
  await page.goto("/purchases/new");
  const what = page.getByRole("group", { name: "What did you buy?", exact: true });
  await what.getByRole("combobox").click();
  await what.getByRole("option", { name: "New stock item" }).click();
  await page.getByRole("radio", { name: "Machine part", exact: true }).check();
  await page.getByLabel("New item name").fill(part);
  await page.getByLabel("Quantity").fill("4");
  await page.getByLabel("Line total").fill("10");
  await expect(page.getByText("$2.50 each").first()).toBeVisible();
  await shot(page, "purchase_machine-part");
  await page.getByRole("button", { name: "Save purchase" }).click();
  await expect(page).toHaveURL(/\/purchases(\/\d+)?$/);

  // Stock: its own Machine parts group.
  await page.goto("/stock?show=machine-parts");
  const panel = page.getByRole("region", { name: "Machine parts" });
  const row = panel.getByRole("link", { name: new RegExp(part) }).filter({ visible: true });
  await expect(row).toBeVisible();
  await shot(page, "stock_machine-parts");
  await row.click();
  await expect(page.getByRole("heading", { level: 1, name: part })).toBeVisible();
  await expect(page.getByText("4 in stock")).toBeVisible();

  // Fit 1 to the printer.
  await page.getByLabel("Fitted to").selectOption({ label: printer });
  await page.getByLabel("Note").fill("old one clogged");
  await page.getByRole("button", { name: "Fit part" }).click();
  await expect(page.getByText(`1 × ${part} fitted to ${printer}. 3 left.`)).toBeVisible();
  await checkPage(page);
  await shot(page, "part_fitted");

  // The machine shows it, with its cost.
  await page.getByRole("link", { name: printer }).first().click();
  const fitted = page.getByRole("region", { name: /Parts fitted/ });
  await expect(fitted.getByText("$2.50").first()).toBeVisible();
  await checkPage(page);
  await shot(page, "machine_parts-fitted");

  // Owner undoes it: back in stock.
  await confirmAction(page, /^Undo/, "Undo");
  await expect(page.getByText("Undone: the part is back in stock.")).toBeVisible();
  await page.goto("/stock?show=machine-parts");
  await expect(
    page.getByRole("region", { name: "Machine parts" }).getByText("4 pcs").filter({ visible: true }).first(),
  ).toBeVisible();
});
