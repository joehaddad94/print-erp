import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { editLog, expenses, purchases, stockItems } from "@/db/schema";
import { createExpense, getExpense, updateExpense } from "@/server/expenses/service";
import { validatePurchase } from "@/server/purchases/schema";
import {
  addPurchaseLines,
  createPurchase,
  deletePurchase,
  getPurchase,
  listPurchases,
  updatePurchase,
} from "@/server/purchases/service";
import { findOrCreateSupplier } from "@/server/suppliers/service";
import { currentAverage, onHand } from "@/server/stock/ledger";
import { setupTestDb } from "./helpers";

const { db } = setupTestDb();

/** Form values of an invoice with lines 0 and 2 (1 was removed in the form). */
const invoiceForm = (supplierId: number, extra: Record<string, string> = {}) => ({
  spentOn: "2026-12-04",
  currency: "USD",
  supplierId: String(supplierId),
  paymentMethod: "cash",
  reference: "INV-7",
  notes: "Saturday run",
  lines: "0,2",
  "category.0": "filament",
  "newMaterial.0": "PLA",
  "newColor.0": "Black",
  "grams.0": "2000",
  "brand.0": "eSun",
  "amount.0": "36",
  "category.2": "packaging",
  "newPackagingName.2": "Small box",
  "pieces.2": "50",
  "amount.2": "20",
  ...extra,
});

async function saveInvoice() {
  const sup = await findOrCreateSupplier(db, { name: "Spool corner", contact: null });
  const v = validatePurchase(invoiceForm(sup.id));
  if (!v.ok) throw new Error(JSON.stringify(v.state.fieldErrors));
  return { id: await createPurchase(db, v.header, v.lines), supplierId: sup.id };
}

describe("Purchase invoices (Joe, Dec 4)", () => {
  it("one invoice holds every line; each line adds its stock at its own price", async () => {
    const { id } = await saveInvoice();
    const p = (await getPurchase(db, id))!;
    expect(p).toMatchObject({ reference: "INV-7", notes: "Saturday run", total: 56, supplierName: "Spool corner" });
    expect(p.lines.map((l) => l.boughtName)).toEqual(["PLA Black", "Small box"]);
    expect(p.lines.every((l) => l.spentOn === "2026-12-04" && l.paymentMethod === "cash")).toBe(true);
    const [pla] = await db.select().from(stockItems).where(eq(stockItems.name, "PLA Black"));
    expect(await onHand(db, pla!.id)).toBe(2000);
    expect(await currentAverage(db, pla!.id)).toBeCloseTo(0.018, 10);
    const list = await listPurchases(db);
    expect(list).toHaveLength(1);
    expect(list[0]!.lines).toHaveLength(2);
  });

  it("reports a missing field on its own line, and needs at least one item", async () => {
    const v = validatePurchase(invoiceForm(1, { "grams.0": "", "amount.2": "" }));
    expect(v.ok).toBe(false);
    if (!v.ok) expect(Object.keys(v.state.fieldErrors!).sort()).toEqual(["amount.2", "grams.0"]);
    const none = validatePurchase({ ...invoiceForm(1), lines: "" });
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.state.error).toBe("Add at least one item");
  });

  it("editing the invoice moves every line with it, logged", async () => {
    const { id, supplierId } = await saveInvoice();
    await updatePurchase(db, id, {
      spentOn: "2026-12-01",
      currency: "LBP",
      lbpRate: 90000,
      supplierId,
      supplierSearch: null,
      paymentMethod: "whish",
      reference: "INV-8",
      notes: null,
    });
    const p = (await getPurchase(db, id))!;
    expect(
      p.lines.every((l) => l.spentOn === "2026-12-01" && l.currency === "LBP" && l.paymentMethod === "whish"),
    ).toBe(true);
    // 36 (now LBP) for 2000 g: the price per gram follows the new rate.
    const [pla] = await db.select().from(stockItems).where(eq(stockItems.name, "PLA Black"));
    expect(await currentAverage(db, pla!.id)).toBeCloseTo(36 / 90000 / 2000, 12);
    const log = await db.select().from(editLog).where(eq(editLog.tableName, "purchases"));
    expect(log.map((r) => r.field).sort()).toEqual([
      "currency",
      "notes",
      "payment_method",
      "rate_to_usd",
      "reference",
      "spent_on",
    ]);
  });

  it("a line edited on its own keeps the invoice's date and currency", async () => {
    const { id } = await saveInvoice();
    const line = (await getPurchase(db, id))!.lines[0]!;
    const e = (await getExpense(db, line.id))!;
    await updateExpense(db, line.id, {
      ...(validatePurchase(invoiceForm(1)) as { ok: true; lines: Parameters<typeof updateExpense>[2][] }).lines[0]!,
      filamentId: e.stockItemId,
      newMaterial: null,
      newColor: null,
      spentOn: "2020-01-01",
      amount: 40,
    });
    const after = (await getExpense(db, line.id))!;
    expect(after).toMatchObject({ spentOn: "2026-12-04", amount: 40, currency: "USD" });
  });

  it("adds items later with the invoice's details; delete removes every line and its stock", async () => {
    const { id } = await saveInvoice();
    const v = validatePurchase({
      spentOn: "2026-12-04",
      currency: "USD",
      lines: "0",
      "category.0": "packaging",
      "newPackagingName.0": "Big box",
      "pieces.0": "10",
      "amount.0": "8",
    });
    if (!v.ok) throw new Error(JSON.stringify(v.state.fieldErrors));
    await addPurchaseLines(db, id, v.lines);
    const p = (await getPurchase(db, id))!;
    expect(p.lines).toHaveLength(3);
    expect(p.lines[2]).toMatchObject({ boughtName: "Big box", supplierName: "Spool corner", paymentMethod: "cash" });
    await deletePurchase(db, id);
    expect(await getPurchase(db, id)).toBeNull();
    expect(await listPurchases(db)).toHaveLength(0);
    const [pla] = await db.select().from(stockItems).where(eq(stockItems.name, "PLA Black"));
    expect(await onHand(db, pla!.id)).toBe(0);
  });

  it("a purchase entered on its own (a machine) gets a one-line invoice; running costs get none", async () => {
    const m = await createExpense(db, {
      spentOn: "2026-12-04",
      category: "machine",
      amount: 189,
      currency: "USD",
      lbpRate: null,
      supplierId: null,
      description: null,
      paidTo: null,
      paymentMethod: undefined,
      repeatsMonthly: false,
      supplierSearch: null,
      notes: null,
      filamentId: null,
      newMaterial: null,
      newColor: null,
      grams: null,
      emptySpoolWeightG: null,
      brand: null,
      packagingId: null,
      newPackagingName: null,
      pieces: null,
      machineName: "Ender 3",
      machineType: "printer",
      machineModel: null,
      machineNozzleMm: null,
      machineBedXMm: null,
      machineBedYMm: null,
      machineLifeHours: null,
      machinePowerKw: null,
    });
    const [row] = await db.select().from(expenses).where(eq(expenses.id, m));
    expect(row!.purchaseId).not.toBeNull();
    expect(await db.select().from(purchases)).toHaveLength(1);
  });
});
