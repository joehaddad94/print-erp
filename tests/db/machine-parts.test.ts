import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { editLog, expenses, machines, stockItems } from "@/db/schema";
import { setPassword } from "@/server/auth/service";
import { purchaseStockOptions, updateExpense, getExpense } from "@/server/expenses/service";
import { FitError, fitPart, partsFitted, unfitPart } from "@/server/machines/parts";
import { validatePurchase } from "@/server/purchases/schema";
import { createPurchase, updatePurchase } from "@/server/purchases/service";
import { createStockItem } from "@/server/stock/items";
import { currentAverage, onHand } from "@/server/stock/ledger";
import { setupTestDb } from "./helpers";

const { db } = setupTestDb();

let joe: number;
let printer: number;
beforeEach(async () => {
  joe = await setPassword(db, "joe", "correct horse battery");
  const [m] = await db
    .insert(machines)
    .values({ name: "Ender-3 V3 SE", type: "printer", purchaseAmount: 200, expectedLifeHours: 3000 })
    .returning();
  printer = m!.id;
});

const buyNozzles = async (pieces = "5", amount = "10") => {
  const v = validatePurchase({
    spentOn: "2026-12-30",
    currency: "USD",
    paymentMethod: "cash",
    lines: "0,1",
    "category.0": "machine_part",
    "newPackagingName.0": "Nozzle  0.4 mm",
    "pieces.0": pieces,
    "amount.0": amount,
    "category.1": "filament",
    "newMaterial.1": "PLA",
    "newColor.1": "Black",
    "grams.1": "1000",
    "amount.1": "18",
  });
  if (!v.ok) throw new Error(JSON.stringify(v.state));
  const id = await createPurchase(db, v.header, v.lines);
  const [nozzle] = await db.select().from(stockItems).where(eq(stockItems.type, "machine_part"));
  return { purchaseId: id, nozzle: nozzle! };
};

describe("Machine parts (Dec 30)", () => {
  it("a machine part on an invoice becomes a machine_part stock item in pieces, at price each", async () => {
    const { nozzle } = await buyNozzles();
    expect(nozzle).toMatchObject({ name: "Nozzle 0.4 mm", type: "machine_part", unit: "pieces" });
    expect(await onHand(db, nozzle.id)).toBe(5);
    expect(await currentAverage(db, nozzle.id)).toBeCloseTo(2, 6);
    const opts = await purchaseStockOptions(db);
    expect(opts.find((o) => o.id === nozzle.id)?.type).toBe("machine_part");
  });

  it("a part line needs pieces and a part, with a part-specific message", () => {
    const v = validatePurchase({
      spentOn: "2026-12-30",
      currency: "USD",
      lines: "0",
      "category.0": "machine_part",
      "amount.0": "10",
    });
    expect(v.ok).toBe(false);
    if (!v.ok) {
      const errs = JSON.stringify(v.state);
      expect(errs).toContain("Choose a machine part or name a new one");
      expect(errs).toContain("Enter how many pieces");
    }
  });

  it("editing the line's pieces or price moves its stock and average", async () => {
    const { nozzle } = await buyNozzles();
    const [line] = await db.select().from(expenses).where(eq(expenses.category, "machine_part"));
    const e = (await getExpense(db, line!.id))!;
    await updateExpense(
      db,
      line!.id,
      {
        ...e,
        lbpRate: null,
        supplierSearch: null,
        paymentMethod: "cash",
        filamentId: null,
        newMaterial: null,
        newColor: null,
        grams: null,
        emptySpoolWeightG: null,
        packagingId: null,
        newPackagingName: null,
        pieces: 4,
        amount: 12,
        machineName: null,
        machineType: undefined,
        machineModel: null,
        machineNozzleMm: null,
        machineBedXMm: null,
        machineBedYMm: null,
        machineLifeHours: null,
        machinePowerKw: null,
      },
      joe,
    );
    expect(await onHand(db, nozzle.id)).toBe(4);
    expect(await currentAverage(db, nozzle.id)).toBeCloseTo(3, 6);
  });

  it("an invoice edit keeps the part's pieces", async () => {
    const { purchaseId, nozzle } = await buyNozzles();
    await updatePurchase(
      db,
      purchaseId,
      {
        spentOn: "2026-12-29",
        supplierId: null,
        currency: "USD",
        lbpRate: null,
        paymentMethod: "card",
        supplierSearch: null,
        reference: null,
        notes: null,
      },
      joe,
    );
    expect(await onHand(db, nozzle.id)).toBe(5);
  });

  it("fitting takes pieces out at the average, logs it on the machine, and can be undone", async () => {
    const { nozzle } = await buyNozzles();
    const r = await fitPart(
      db,
      { stockItemId: nozzle.id, machineId: printer, qty: 2, fittedOn: "2026-12-30", note: "clogged" },
      joe,
    );
    expect(r).toMatchObject({ item: "Nozzle 0.4 mm", machine: "Ender-3 V3 SE", left: 3 });
    expect(await onHand(db, nozzle.id)).toBe(3);
    const rows = await partsFitted(db, { machineId: printer });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ qty: 2, part: "Nozzle 0.4 mm", note: "clogged" });
    expect(rows[0]!.costUsd).toBeCloseTo(4, 6);
    expect(await partsFitted(db, { stockItemId: nozzle.id })).toHaveLength(1);
    const logs = await db.select().from(editLog).where(eq(editLog.tableName, "stock_items"));
    expect(logs.some((l) => l.reason === "Fitted to Ender-3 V3 SE · clogged")).toBe(true);

    await unfitPart(db, r.movementId, joe);
    expect(await onHand(db, nozzle.id)).toBe(5);
    expect(await partsFitted(db, { machineId: printer })).toHaveLength(0);
    await expect(unfitPart(db, r.movementId, joe)).rejects.toThrow(FitError);
  });

  it("refuses more than is in stock, a non-part, and a missing machine", async () => {
    const { nozzle } = await buyNozzles("1", "2");
    const fit = (o: Partial<Parameters<typeof fitPart>[1]>) =>
      fitPart(db, { stockItemId: nozzle.id, machineId: printer, qty: 1, fittedOn: "2026-12-30", note: null, ...o });
    await expect(fit({ qty: 2 })).rejects.toThrow("Only 1 Nozzle 0.4 mm in stock.");
    await expect(fit({ qty: 1.5 })).rejects.toThrow(FitError);
    await expect(fit({ machineId: 99999 })).rejects.toThrow("Choose the machine it went into.");
    const [pla] = await db.select().from(stockItems).where(eq(stockItems.type, "filament"));
    await expect(fit({ stockItemId: pla!.id })).rejects.toThrow("Choose a machine part.");
    await fit({});
    await expect(fit({})).rejects.toThrow("No Nozzle 0.4 mm in stock.");
  });

  it("New stock item can create a machine part with an opening count", async () => {
    const { id } = await createStockItem(db, {
      type: "machine_part",
      material: null,
      color: null,
      name: "Belt GT2",
      reorderLevel: 1,
      quantity: 2,
      price: 6,
    });
    const [b] = await db.select().from(stockItems).where(eq(stockItems.id, id));
    expect(b).toMatchObject({ type: "machine_part", unit: "pieces" });
    expect(await onHand(db, id)).toBe(2);
  });
});

describe("Machine parts on Today (Dec 30)", () => {
  it("a part below its warning level shows Low on Today", async () => {
    const { needsYou } = await import("@/server/today/service");
    await createStockItem(db, {
      type: "machine_part",
      material: null,
      color: null,
      name: "Belt GT2",
      reorderLevel: 2,
      quantity: 1,
      price: 6,
    });
    const items = await needsYou(db);
    expect(items.some((i) => i.title === "Belt GT2 is low")).toBe(true);
  });
});
