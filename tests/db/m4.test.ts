import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, isNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  adjustments,
  editLog,
  machines,
  orderItems,
  printJobItems,
  printJobs,
  products,
  recipes,
  settings,
  stockItems,
  stockMovements,
} from "@/db/schema";
import { seed } from "@/db/seed";
import { expenseSchema } from "@/server/expenses/schema";
import { createExpense } from "@/server/expenses/service";
import {
  deleteJob,
  editFinishedJob,
  finishJob,
  getJob,
  listJobs,
  PrintError,
  startJob,
  startJobFromFile,
  weighFilament,
  type FinishFormInput,
} from "@/server/printing/service";
import { addLine, createOrder, setStatus } from "@/server/orders/service";
import { restoreChange } from "@/server/history/service";
import { setPassword } from "@/server/auth/service";
import { importSchema } from "@/server/recipes/schema";
import { importRecipe } from "@/server/recipes/service";
import { setSetting } from "@/server/settings/service";
import { currentAverage, onHand } from "@/server/stock/ledger";
import { putLocal } from "@/server/storage";
import { syntheticGcode } from "../support/synthetic-gcode";
import { setupTestDb } from "./helpers";

const { db } = setupTestDb();
const close = (a: number | null | undefined, b: number) => expect(a!).toBeCloseTo(b, 5);

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "print-erp-m4-"));
  process.env.LOCAL_UPLOAD_DIR = dir;
  delete process.env.BLOB_READ_WRITE_TOKEN;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Plan §M1 assumptions: PLA $17.50/kg, $0.64/kWh, 0.12 kW, machine $200 ÷ 3,000 h. */
let printer: number;
let pla: number;
beforeEach(async () => {
  await seed(db);
  await setSetting(db, "electricity_kwh_price", 0.64);
  const [m] = await db.select().from(machines);
  await db
    .update(machines)
    .set({ purchaseAmount: 200, expectedLifeHours: 3000, avgPowerKw: 0.12 })
    .where(eq(machines.id, m!.id));
  printer = m!.id;
  await createExpense(
    db,
    expenseSchema.parse({
      spentOn: "2026-11-01",
      category: "filament",
      amount: "17.50",
      currency: "USD",
      newMaterial: "PLA",
      newColor: "Black",
      grams: "1000",
    }),
  );
  [{ id: pla }] = (await db.select({ id: stockItems.id }).from(stockItems).where(eq(stockItems.type, "filament"))) as [
    { id: number },
  ];
});

let fileN = 0;
async function recipe(name: string, grams: number, ids: string[], seconds = 3600) {
  const text = syntheticGcode({
    objects: [{ name: `${name}.stl`, ids }],
    totalGrams: grams,
    timeSeconds: seconds + fileN++,
  });
  const fileUrl = await putLocal(`${name}.gcode`, new TextEncoder().encode(text));
  return importRecipe(
    db,
    importSchema.parse({
      fileUrl,
      fileName: `${name}.gcode`,
      name,
      recipeGroup: null,
      changeNote: null,
      items: [
        {
          productId: null,
          newProductName: name,
          objectName: `${name}.stl`,
          qty: ids.length,
          gramsPerPiece: grams / ids.length,
        },
      ],
    }),
  );
}

const finishInput = (job: Awaited<ReturnType<typeof getJob>>, o: Partial<FinishFormInput> = {}): FinishFormInput => ({
  hours: 1,
  hoursSource: "gcode_estimate",
  stoppedAtPct: 100,
  powerCut: false,
  failureReason: null,
  good: Object.fromEntries(job!.items.map((i) => [i.line.id, i.line.qtyPlanned])),
  weighed: {},
  ...o,
});

/** The product's stock item; prints go to the filament's colour (Dec 28), e.g. "Croix · White". */
async function productStock(name: string) {
  const [s] = await db
    .select()
    .from(stockItems)
    .where(
      and(
        sql`(${stockItems.name} = ${name} or ${stockItems.name} like ${name + " · %"})`,
        isNull(stockItems.deletedAt),
      ),
    )
    .orderBy(sql`${stockItems.color} is null`);
  return s!;
}

describe("J-01 golden path (padel numbers)", () => {
  it("Start → Finish 1 good: job 0.76841, unit 0.87319, stock +1, filament −29.22 g", async () => {
    const r = await recipe("Padel holder", 29.22, ["1"], 6450);
    const id = await startJob(db, {
      recipeId: r.id,
      machineId: printer,
      filamentId: pla,
      secondFilamentId: null,
      firstFilamentGrams: null,
    });
    const res = await finishJob(db, id, finishInput(await getJob(db, id), { hours: 6450.35 / 3600 }));
    expect(res.complete).toBe(true);
    const job = (await getJob(db, id))!;
    close(job.jobCostUsd, 0.76841);
    expect(job.hoursSource).toBe("gcode_estimate");
    close(job.items[0]!.line.unitCostUsd, 0.87319);
    const stock = await productStock("Padel holder");
    expect(await onHand(db, stock.id)).toBe(1);
    close(await currentAverage(db, stock.id), 0.87319);
    close(await onHand(db, pla), 1000 - 29.22);
    expect(job.filaments[0]!.line.gramsSource).toBe("recipe_estimate");
  });
});

describe("J-03 busy printer (D34)", () => {
  it("refuses a second Start, and the database refuses a direct second insert (F-03)", async () => {
    const r = await recipe("Clip", 10, ["1", "2"]);
    await startJob(db, {
      recipeId: r.id,
      machineId: printer,
      filamentId: pla,
      secondFilamentId: null,
      firstFilamentGrams: null,
    });
    await expect(
      startJob(db, {
        recipeId: r.id,
        machineId: printer,
        filamentId: pla,
        secondFilamentId: null,
        firstFilamentGrams: null,
      }),
    ).rejects.toThrow(/is busy/);
    await expect(db.insert(printJobs).values({ recipeId: r.id, machineId: printer })).rejects.toThrow();
  });
});

describe("J-04/J-05/J-06 croix partial success", () => {
  it("J-04 still the allowance after 20 prints (Dec 15): 3 of 4 good → +3 at 0.08846, waste 0.07785", async () => {
    const r = await recipe("Croix", 8.47, ["1", "2", "3", "4"], 4094);
    for (let k = 0; k < 20; k++) {
      const id = await startJob(db, {
        recipeId: r.id,
        machineId: printer,
        filamentId: pla,
        secondFilamentId: null,
        firstFilamentGrams: null,
      });
      await finishJob(db, id, finishInput(await getJob(db, id), { hours: 0.1 }));
    }
    const before = await onHand(db, (await productStock("Croix")).id);
    const id = await startJob(db, {
      recipeId: r.id,
      machineId: printer,
      filamentId: pla,
      secondFilamentId: null,
      firstFilamentGrams: null,
    });
    const job = (await getJob(db, id))!;
    expect(job.failureMethod).toBe("allowance");
    await finishJob(db, id, finishInput(job, { hours: 4094.37 / 3600, good: { [job.items[0]!.line.id]: 3 } }));
    const done = (await getJob(db, id))!;
    close(done.jobCostUsd, 0.31139);
    close(done.items[0]!.line.unitCostUsd, 0.31139 / (4 * 0.88));
    close(done.wasteCostUsd, 0.07785);
    expect(done.items[0]!.line.qtyFailed).toBe(1);
    expect((await onHand(db, (await productStock("Croix")).id)) - before).toBe(3);
  });
  it("J-05 stopped at 60%, not weighed → 5.082 g, estimated", async () => {
    const r = await recipe("Croix", 8.47, ["1", "2", "3", "4"]);
    const id = await startJob(db, {
      recipeId: r.id,
      machineId: printer,
      filamentId: pla,
      secondFilamentId: null,
      firstFilamentGrams: null,
    });
    const res = await finishJob(db, id, finishInput(await getJob(db, id), { stoppedAtPct: 60, good: {} }));
    expect(res.complete && res.estimated).toBe(true);
    close((await getJob(db, id))!.filaments[0]!.line.gramsUsed, 5.082);
  });
  it("J-06 weighed grams win, source weighed, not estimated", async () => {
    const r = await recipe("Croix", 8.47, ["1", "2", "3", "4"]);
    const id = await startJob(db, {
      recipeId: r.id,
      machineId: printer,
      filamentId: pla,
      secondFilamentId: null,
      firstFilamentGrams: null,
    });
    const job = await getJob(db, id);
    const res = await finishJob(db, id, finishInput(job, { weighed: { [job!.filaments[0]!.line.id]: 9.1 } }));
    expect(res.complete && res.estimated).toBe(false);
    const f = (await getJob(db, id))!.filaments[0]!.line;
    expect([f.gramsUsed, f.gramsSource, f.weighedGrams]).toEqual([9.1, "weighed", 9.1]);
  });
});

describe("J-07 snapshots", () => {
  it("changing the electricity price after Start doesn't change that job's cost", async () => {
    const r = await recipe("Padel holder", 29.22, ["1"]);
    const id = await startJob(db, {
      recipeId: r.id,
      machineId: printer,
      filamentId: pla,
      secondFilamentId: null,
      firstFilamentGrams: null,
    });
    await setSetting(db, "electricity_kwh_price", 5);
    await finishJob(db, id, finishInput(await getJob(db, id), { hours: 6450.35 / 3600 }));
    close((await getJob(db, id))!.jobCostUsd, 0.76841);
  });
  it("an input missing at Start is filled at Finish; still missing → refused with the list", async () => {
    await db.insert(settings).values({ key: "electricity_kwh_price", value: sql`'null'::jsonb` });
    const r = await recipe("Clip", 10, ["1", "2"]);
    const id = await startJob(db, {
      recipeId: r.id,
      machineId: printer,
      filamentId: pla,
      secondFilamentId: null,
      firstFilamentGrams: null,
    });
    const err = await finishJob(db, id, finishInput(await getJob(db, id))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PrintError);
    expect((err as PrintError).missing).toEqual(["electricity_price"]);
    expect((await getJob(db, id))!.finishedAt).toBeNull();
    await setSetting(db, "electricity_kwh_price", 0.64);
    await expect(finishJob(db, id, finishInput(await getJob(db, id)))).resolves.toMatchObject({ complete: true });
  });
});

describe("J-08 editing a finished job (D13)", () => {
  it("good count edit updates the stock movement and logs both", async () => {
    const r = await recipe("Croix", 8.47, ["1", "2", "3", "4"]);
    const id = await startJob(db, {
      recipeId: r.id,
      machineId: printer,
      filamentId: pla,
      secondFilamentId: null,
      firstFilamentGrams: null,
    });
    await finishJob(db, id, finishInput(await getJob(db, id)));
    const job = (await getJob(db, id))!;
    const stock = await productStock("Croix");
    expect(await onHand(db, stock.id)).toBe(4);
    await editFinishedJob(db, id, finishInput(job, { good: { [job.items[0]!.line.id]: 2 } }));
    expect(await onHand(db, stock.id)).toBe(2);
    const log = await db.select().from(editLog);
    expect(log.map((l) => `${l.tableName}.${l.field}`)).toEqual(
      expect.arrayContaining(["print_job_items.qty_good", "stock_movements.amount"]),
    );
    close(await onHand(db, pla), 1000 - 8.47);
  });
  it("two filaments: grams split as entered at Start", async () => {
    const r = await recipe("Clip", 10, ["1", "2"]);
    await createExpense(
      db,
      expenseSchema.parse({
        spentOn: "2026-11-01",
        category: "filament",
        amount: "20",
        currency: "USD",
        newMaterial: "PLA",
        newColor: "White",
        grams: "1000",
      }),
    );
    const [white] = await db.select().from(stockItems).where(eq(stockItems.name, "PLA White"));
    const id = await startJob(db, {
      recipeId: r.id,
      machineId: printer,
      filamentId: pla,
      secondFilamentId: white!.id,
      firstFilamentGrams: 7,
    });
    await finishJob(db, id, finishInput(await getJob(db, id), { stoppedAtPct: 50, good: {} }));
    const lines = (await getJob(db, id))!.filaments.map((f) => f.line.gramsUsed);
    expect(lines).toEqual([3.5, 1.5]);
    const job = (await getJob(db, id))!;
    await editFinishedJob(db, id, finishInput(job, { stoppedAtPct: 100 }));
    expect((await getJob(db, id))!.filaments.map((f) => f.line.gramsUsed)).toEqual([7, 3]);
  });
});

describe("J-09 weigh filament", () => {
  it("612 g and 402 g, empty 140 g each → measured 734 g; difference stored once", async () => {
    const adj = await weighFilament(db, { filamentId: pla, readings: [612, 402], emptySpoolG: 140, reason: null });
    expect([adj.measured, adj.expected, adj.difference]).toEqual([734, 1000, -266]);
    expect(await onHand(db, pla)).toBe(734);
    const moves = await db.select().from(stockMovements).where(eq(stockMovements.adjustmentId, adj.id));
    expect(moves).toHaveLength(1);
    expect(await db.select().from(adjustments)).toHaveLength(1);
    const [f] = await db.select().from(stockItems).where(eq(stockItems.id, pla));
    expect(f!.emptySpoolWeightG).toBe(140);
  });
});

describe("S-01 Start from a .gcode file (Nov 26)", () => {
  const start = () => ({ machineId: printer, filamentId: pla, secondFilamentId: null, firstFilamentGrams: null });
  async function fileInput(name: string, grams: number, recipeGroup: string | null = null) {
    const text = syntheticGcode({
      objects: [{ name: `${name}.stl`, ids: ["1"] }],
      totalGrams: grams,
      timeSeconds: 3600 + fileN++,
    });
    const fileUrl = await putLocal(`${name}.gcode`, new TextEncoder().encode(text));
    return importSchema.parse({
      fileUrl,
      fileName: `${name}.gcode`,
      name,
      recipeGroup,
      changeNote: null,
      items: [{ productId: null, newProductName: name, objectName: `${name}.stl`, qty: 1, gramsPerPiece: grams }],
    });
  }

  it("saves the file as a recipe and starts the print together", async () => {
    const res = await startJobFromFile(db, { recipe: await fileInput("Croix", 12), start: start() });
    const job = (await getJob(db, res.jobId))!;
    expect(job.recipe.id).toBe(res.recipeId);
    expect(job.recipe.version).toBe(1);
    close(job.filaments[0]!.line.gramsUsed, 12);
  });

  it("can save the file as a new version of a saved recipe", async () => {
    const v1 = await recipe("Hook", 10, ["1"]);
    const [r1] = await db.select().from(recipes).where(eq(recipes.id, v1.id));
    const res = await startJobFromFile(db, { recipe: await fileInput("Hook", 11, r1!.recipeGroup), start: start() });
    const [r2] = await db.select().from(recipes).where(eq(recipes.id, res.recipeId));
    expect(r2!.version).toBe(2);
    expect(r2!.isCurrent).toBe(true);
  });

  it("a refused Start (busy printer) saves no recipe and no product", async () => {
    await startJobFromFile(db, { recipe: await fileInput("First", 5), start: start() });
    const before = (await db.select().from(recipes)).length;
    const productsBefore = (await db.select().from(products)).length;
    await expect(startJobFromFile(db, { recipe: await fileInput("Second", 5), start: start() })).rejects.toThrow(
      /is busy/,
    );
    expect((await db.select().from(recipes)).length).toBe(before);
    expect((await db.select().from(products)).length).toBe(productsBefore);
  });
});

describe("R4 finished pieces go to open orders, due soonest first", () => {
  it("3 good pieces: 2 to the order due tomorrow, 1 to the later one; quotes and undated wait", async () => {
    const r = await recipe("Croix", 30, ["1", "2", "3"]);
    const [item] = await db.select().from(products).where(eq(products.name, "Croix"));
    await db.update(products).set({ salePriceUsd: 3 }).where(eq(products.id, item!.id));
    const mk = async (dueOn: string | null, qty: number, status?: "quoted") => {
      const id = await createOrder(db, {
        channel: "whatsapp",
        customerId: null,
        newCustomerName: null,
        dueOn,
        currency: "USD",
        rateToUsd: 1,
        deliveryCharge: null,
        deliveredBy: null,
        notes: null,
      });
      if (status) await setStatus(db, id, status);
      const line = await addLine(db, id, { productId: item!.id, quantity: qty, unitPrice: null, customization: null });
      return line;
    };
    const undated = await mk(null, 2);
    const later = await mk("2026-12-10", 2);
    const quote = await mk("2026-12-01", 2, "quoted");
    const soon = await mk("2026-12-02", 2);
    const id = await startJob(db, {
      recipeId: r.id,
      machineId: printer,
      filamentId: pla,
      secondFilamentId: null,
      firstFilamentGrams: null,
    });
    await finishJob(db, id, finishInput(await getJob(db, id)));
    const reserved = async (line: number) =>
      (await db.select().from(orderItems).where(eq(orderItems.id, line)))[0]!.qtyReserved;
    expect([await reserved(soon), await reserved(later), await reserved(quote), await reserved(undated)]).toEqual([
      2, 1, 0, 0,
    ]);
  });
});

describe("Prints list (Dec 3)", () => {
  const start = (recipeId: number) =>
    startJob(db, { recipeId, machineId: printer, filamentId: pla, secondFilamentId: null, firstFilamentGrams: null });

  it("every job newest first, with status, pieces, grams and cost; an edit updates cost, stock and status", async () => {
    const r = await recipe("Croix", 8, ["1", "2", "3", "4"]);
    const done = await start(r.id);
    await finishJob(db, done, finishInput(await getJob(db, done)));
    const partial = await start(r.id);
    let job = (await getJob(db, partial))!;
    await finishJob(db, partial, finishInput(job, { good: { [job.items[0]!.line.id]: 3 } }));
    const failed = await start(r.id);
    job = (await getJob(db, failed))!;
    await finishJob(
      db,
      failed,
      finishInput(job, { stoppedAtPct: 50, failureReason: "Spaghetti", good: { [job.items[0]!.line.id]: 0 } }),
    );
    const running = await start(r.id);

    const rows = await listJobs(db);
    expect(rows.map((j) => [j.id, j.status])).toEqual([
      [running, "printing"],
      [failed, "failed"],
      [partial, "partial"],
      [done, "done"],
    ]);
    const byId = new Map(rows.map((j) => [j.id, j]));
    expect(byId.get(done)).toMatchObject({
      title: "Croix · Black",
      planned: 4,
      good: 4,
      machineName: expect.any(String),
    });
    expect(byId.get(done)!.grams).toBeCloseTo(8, 5);
    expect(byId.get(failed)!.grams).toBeCloseTo(4, 5);
    expect(byId.get(failed)!.failureReason).toBe("Spaghetti");
    expect(byId.get(running)!.jobCostUsd).toBeNull();
    expect(byId.get(done)!.jobCostUsd).toBeGreaterThan(0);
    expect(byId.get(partial)!.editedAt).toBeNull();

    // Edit the partial print to all 4 good: stock +1, no waste, status becomes done, marked edited.
    const stock = await productStock("Croix");
    const before = await onHand(db, stock.id);
    job = (await getJob(db, partial))!;
    const wasteBefore = job.wasteCostUsd!;
    expect(wasteBefore).toBeGreaterThan(0);
    await editFinishedJob(db, partial, finishInput(job));
    expect(await onHand(db, stock.id)).toBe(before + 1);
    // Allowance method: the unit cost stays, the missed piece's cost leaves waste.
    expect((await getJob(db, partial))!.wasteCostUsd).toBe(0);
    const after = (await listJobs(db)).find((j) => j.id === partial)!;
    expect(after.status).toBe("done");
    expect(after.good).toBe(4);
    expect(after.editedAt).toBeInstanceOf(Date);
  });
});

describe("Change a print's product, delete a print (Dec 3)", () => {
  const start = (recipeId: number) =>
    startJob(db, { recipeId, machineId: printer, filamentId: pla, secondFilamentId: null, firstFilamentGrams: null });
  const finished = async (recipeId: number) => {
    const id = await start(recipeId);
    await finishJob(db, id, finishInput(await getJob(db, id)));
    return id;
  };
  const order = async (productId: number, qty: number, dueOn: string) => {
    const id = await createOrder(db, {
      channel: "whatsapp",
      customerId: null,
      newCustomerName: null,
      dueOn,
      currency: "USD",
      rateToUsd: 1,
      deliveryCharge: null,
      deliveredBy: null,
      notes: null,
    });
    return addLine(db, id, { productId, quantity: qty, unitPrice: null, customization: null });
  };
  const reserved = async (lineId: number) =>
    (await db.select().from(orderItems).where(eq(orderItems.id, lineId)))[0]!.qtyReserved;

  it("product change moves the pieces and their cost to the other product, and is logged", async () => {
    const r = await recipe("Croix", 8, ["1", "2", "3", "4"]);
    await recipe("Star", 5, ["1"]);
    const id = await finished(r.id);
    const croix = await productStock("Croix");
    const [star] = await db.select().from(products).where(eq(products.name, "Star"));
    const job = (await getJob(db, id))!;
    const unit = job.items[0]!.line.unitCostUsd!;
    await editFinishedJob(db, id, finishInput(job, { products: { [job.items[0]!.line.id]: star!.id } }));
    expect(await onHand(db, croix.id)).toBe(0);
    const starStock = await productStock("Star");
    expect(await onHand(db, starStock.id)).toBe(4);
    close(await currentAverage(db, starStock.id), unit);
    const [line] = await db.select().from(printJobItems).where(eq(printJobItems.id, job.items[0]!.line.id));
    expect(line!.productId).toBe(star!.id);
    const log = await db.select().from(editLog);
    expect(log.map((l) => `${l.tableName}.${l.field}`)).toEqual(
      expect.arrayContaining(["print_job_items.product_id", "stock_movements.stock_item_id"]),
    );
  });

  it("delete a finished print: pieces out, filament back, late reservations released; restore puts it all back", async () => {
    const r = await recipe("Croix", 8, ["1", "2", "3", "4"]);
    const first = await finished(r.id); // 4 pieces
    const croix = await productStock("Croix");
    const [p] = await db.select().from(products).where(eq(products.name, "Croix"));
    await db.update(products).set({ salePriceUsd: 3 }).where(eq(products.id, p!.id));
    const soon = await order(p!.id, 2, "2026-12-05");
    const late = await order(p!.id, 2, "2026-12-20");
    expect([await reserved(soon), await reserved(late)]).toEqual([2, 2]);
    const second = await finished(r.id); // 4 more, 8 on hand, 4 reserved
    // 7 of 8 go (sold or used): deleting the second print leaves 1 - 4 = -3.
    await db.insert(stockMovements).values({ stockItemId: croix.id, amount: -3, reason: "count", movedAt: new Date() });
    expect(await onHand(db, croix.id)).toBe(5);
    await deleteJob(db, second);
    expect(await onHand(db, croix.id)).toBe(1);
    close(await onHand(db, pla), 1000 - 8);
    expect(await getJob(db, second)).toBeNull();
    // 1 on hand: the order due last gives both pieces back, the one due soon keeps 1.
    expect([await reserved(soon), await reserved(late)]).toEqual([1, 0]);
    expect((await listJobs(db)).map((j) => j.id)).toEqual([first]);

    const [del] = await db
      .select()
      .from(editLog)
      .where(and(eq(editLog.tableName, "print_jobs"), eq(editLog.rowId, second), eq(editLog.action, "delete")));
    expect(await restoreChange(db, del!.id, await setPassword(db, "joe", "correct horse battery"))).toEqual({
      ok: true,
    });
    expect(await onHand(db, croix.id)).toBe(5);
    close(await onHand(db, pla), 1000 - 16);
    expect((await getJob(db, second))!.items).toHaveLength(1);
    expect([await reserved(soon), await reserved(late)]).toEqual([2, 2]);
    expect(await restoreChange(db, del!.id, await setPassword(db, "joe", "correct horse battery"))).toEqual({
      ok: false,
      error: "That print isn't deleted any more.",
    });
  });

  it("allows a delete that takes stock below zero (pieces already sold, Joe Dec 3)", async () => {
    const r = await recipe("Croix", 8, ["1", "2", "3", "4"]);
    const id = await finished(r.id);
    const croix = await productStock("Croix");
    await db.insert(stockMovements).values({ stockItemId: croix.id, amount: -3, reason: "sale", movedAt: new Date() });
    await deleteJob(db, id);
    expect(await onHand(db, croix.id)).toBe(-3);
  });

  it("delete a running print frees the printer; restore refuses while it's busy again", async () => {
    const r = await recipe("Croix", 8, ["1", "2", "3", "4"]);
    const running = await start(r.id);
    await deleteJob(db, running);
    close(await onHand(db, pla), 1000);
    const next = await start(r.id);
    const [del] = await db
      .select()
      .from(editLog)
      .where(and(eq(editLog.tableName, "print_jobs"), eq(editLog.rowId, running), eq(editLog.action, "delete")));
    expect(await restoreChange(db, del!.id, await setPassword(db, "joe", "correct horse battery"))).toEqual({
      ok: false,
      error: `That printer is busy with print #${next}. Finish it first.`,
    });
  });
});
