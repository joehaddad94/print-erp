import { and, asc, desc, eq, getTableName, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type * as schema from "@/db/schema";
import {
  adjustments,
  editLog,
  machines,
  printJobFilaments,
  printJobItems,
  printJobs,
  products,
  recipeItems,
  recipes,
  stockItems,
  stockMovements,
} from "@/db/schema";
import { NEW_PRINT_FAILURE_METHOD, labourMinutesPerPiece, machineCostPerHour, type MissingInput } from "@/lib/cost";
import { softDeleteLogged, updateLogged, type Tx } from "@/server/edits/engine";
import { allocate, fitColourReservations } from "@/server/orders/allocate";
import { isLow } from "@/lib/filament";
import { appDefaults, currentSettings } from "@/server/settings/service";
import { currentAverage, onHand, recordMovement, replayAverages } from "@/server/stock/ledger";
import {
  cleanColour,
  colourBuckets,
  colourItem,
  filamentColourName,
  productTotals,
  sameColour,
} from "@/server/stock/colours";
import type { ImportInput } from "@/server/recipes/schema";
import { setProductKind } from "@/server/products/service";
import {
  ensureColourChanges,
  prepareImport,
  printsNoDeletedProduct,
  saveFilamentSplit,
  saveImport,
  splitOf,
} from "@/server/recipes/service";
import { gramsByFilament, printAgainPlan } from "@/lib/filament-split";
import { computeFinish, type FinishResult, type JobForFinish } from "./compute";
import { printsEditedAt } from "./history";

type Db = PostgresJsDatabase<typeof schema>;

export class PrintError extends Error {
  constructor(
    message: string,
    readonly missing?: MissingInput[],
    /** The form field the message belongs to, e.g. "good-12". */
    readonly field?: string,
  ) {
    super(message);
    this.name = "PrintError";
  }
}

const MISSING_TEXT: Record<MissingInput, string> = {
  electricity_price: "the electricity price (Settings)",
  machine_power: "the printer's average power (Machines)",
  machine_cost: "the printer's purchase cost (Machines)",
  filament_cost: "a purchase of this filament (Expenses)",
};

export function missingText(missing: MissingInput[]) {
  return missing.map((m) => MISSING_TEXT[m]).join(", ");
}

const num = (v: unknown) => (typeof v === "number" ? v : null);

/** Today's inputs a job snapshots at Start (rule 4). */
async function liveInputs(db: Db | Tx) {
  const s = await currentSettings(db as Db);
  return {
    kwhPriceUsd: num(s.electricity_kwh_price),
    allowancePct: num(s.failure_allowance_pct) ?? 12,
    method: NEW_PRINT_FAILURE_METHOD,
  };
}

function machineCost(m: typeof machines.$inferSelect) {
  return m.purchaseAmount == null
    ? null
    : machineCostPerHour(m.purchaseAmount * m.purchaseRateToUsd, m.expectedLifeHours);
}

/** D34: jobs with no finished_at. */
export async function runningJobs(db: Db) {
  return db
    .select({
      id: printJobs.id,
      startedAt: printJobs.startedAt,
      machineId: printJobs.machineId,
      machineName: machines.name,
      recipeName: recipes.name,
      recipeVersion: recipes.version,
      estimatedSeconds: printJobs.estimatedSeconds,
    })
    .from(printJobs)
    .innerJoin(machines, eq(machines.id, printJobs.machineId))
    .innerJoin(recipes, eq(recipes.id, printJobs.recipeId))
    .where(and(isNull(printJobs.finishedAt), isNull(printJobs.deletedAt)))
    .orderBy(asc(printJobs.startedAt));
}

export async function recentJobs(db: Db, limit = 10) {
  return db
    .select({
      id: printJobs.id,
      finishedAt: printJobs.finishedAt,
      machineName: machines.name,
      recipeName: recipes.name,
      jobCostUsd: printJobs.jobCostUsd,
      wasteCostUsd: printJobs.wasteCostUsd,
    })
    .from(printJobs)
    .innerJoin(machines, eq(machines.id, printJobs.machineId))
    .innerJoin(recipes, eq(recipes.id, printJobs.recipeId))
    .where(and(isNotNull(printJobs.finishedAt), isNull(printJobs.deletedAt)))
    .orderBy(desc(printJobs.finishedAt))
    .limit(limit);
}

export type JobStatus = "printing" | "done" | "partial" | "failed";

/** printing: not finished; failed: no good pieces; partial: some good, or stopped early; done: all good. */
export function jobStatus(j: {
  finishedAt: Date | null;
  planned: number;
  good: number;
  stoppedAtPct: number;
}): JobStatus {
  if (!j.finishedAt) return "printing";
  if (j.good <= 0) return "failed";
  if (j.good < j.planned || j.stoppedAtPct < 100) return "partial";
  return "done";
}

/** Every print job, newest first (the Prints list). */
export async function listJobs(db: Db) {
  const rows = await db
    .select({
      id: printJobs.id,
      startedAt: printJobs.startedAt,
      finishedAt: printJobs.finishedAt,
      stoppedAtPct: printJobs.stoppedAtPct,
      failureReason: printJobs.failureReason,
      jobCostUsd: printJobs.jobCostUsd,
      machineId: printJobs.machineId,
      machineName: machines.name,
      recipeName: recipes.name,
      recipeVersion: recipes.version,
      planned: sql<number>`(select coalesce(sum(i.qty_planned), 0)::int from print_job_items i
        where i.print_job_id = "print_jobs"."id" and i.deleted_at is null)`,
      good: sql<number>`(select coalesce(sum(i.qty_good), 0)::int from print_job_items i
        where i.print_job_id = "print_jobs"."id" and i.deleted_at is null)`,
      grams: sql<number>`(select coalesce(sum(f.grams_used), 0)::float8 from print_job_filaments f
        where f.print_job_id = "print_jobs"."id" and f.deleted_at is null)`,
      itemsText: sql<string | null>`(select string_agg(case when p.variant is null then p.name
          else p.name || ' (' || p.variant || ')' end || coalesce(' · ' || i.color, ''), ', ' order by i.id)
        from print_job_items i join products p on p.id = i.product_id
        where i.print_job_id = "print_jobs"."id" and i.deleted_at is null)`,
      itemCount: sql<number>`(select count(*)::int from print_job_items i
        where i.print_job_id = "print_jobs"."id" and i.deleted_at is null)`,
    })
    .from(printJobs)
    .innerJoin(machines, eq(machines.id, printJobs.machineId))
    .innerJoin(recipes, eq(recipes.id, printJobs.recipeId))
    .where(isNull(printJobs.deletedAt))
    .orderBy(desc(printJobs.startedAt), desc(printJobs.id));
  // Edits of a plate or filament line count too (audit Dec 30), not only the print's own row.
  const edited = await printsEditedAt(
    db,
    rows.map((r) => r.id),
  );
  return rows.map((r) => ({
    ...r,
    /** One product on the plate: its name; several: the recipe's. */
    title: r.itemCount === 1 && r.itemsText ? r.itemsText : r.recipeName,
    status: jobStatus({ ...r, stoppedAtPct: Number(r.stoppedAtPct ?? 100) }),
    editedAt: edited.get(r.id) ?? null,
  }));
}

export type JobRow = Awaited<ReturnType<typeof listJobs>>[number];

/** Everything the Start screen needs, in one call. */
export async function startOptions(db: Db) {
  const [recipeRows, machineRows, filaments, running, live] = await Promise.all([
    db
      .select()
      .from(recipes)
      .where(and(eq(recipes.isCurrent, true), isNull(recipes.deletedAt), printsNoDeletedProduct))
      .orderBy(asc(recipes.name)),
    db
      .select()
      .from(machines)
      .where(and(eq(machines.type, "printer"), eq(machines.status, "active"), isNull(machines.deletedAt)))
      .orderBy(asc(machines.name)),
    filamentChoices(db),
    runningJobs(db),
    liveInputs(db),
  ]);
  const items = recipeRows.length
    ? await db
        .select({
          recipeId: recipeItems.recipeId,
          qty: recipeItems.qtyOnPlate,
          gramsPerPiece: recipeItems.gramsPerPiece,
          name: products.name,
          kind: products.kind,
          productId: recipeItems.productId,
          objectName: recipeItems.objectName,
        })
        .from(recipeItems)
        .innerJoin(products, eq(products.id, recipeItems.productId))
        .where(
          and(
            inArray(
              recipeItems.recipeId,
              recipeRows.map((r) => r.id),
            ),
            isNull(recipeItems.deletedAt),
          ),
        )
    : [];
  const busy = new Map(running.map((j) => [j.machineId, j]));
  // Recipes saved before Dec 4: their colour changes are read from the file once.
  for (const r of recipeRows) if (!r.colourChanges) r.colourChanges = await ensureColourChanges(db, r);
  return {
    ...live,
    recipes: recipeRows.map((r) => ({
      id: r.id,
      name: r.name,
      version: r.version,
      recipeGroup: r.recipeGroup,
      plateGrams: r.gramsOverride ?? r.totalGrams ?? 0,
      estimatedSeconds: r.estimatedSeconds,
      material: r.material,
      printerModel: r.printerModel,
      nozzleMm: r.nozzleMm,
      allowancePct: r.wasteAllowancePctOverride,
      /** Filament per part, in print order (Dec 4): one line unless the file changes colour. */
      split: splitOf(r),
      items: items
        .filter((i) => i.recipeId === r.id)
        .map((i) => ({
          name: i.name,
          kind: i.kind,
          qty: i.qty,
          gramsPerPiece: i.gramsPerPiece,
          productId: i.productId,
          objectName: i.objectName,
        })),
    })),
    printers: machineRows.map((m) => {
      const job = busy.get(m.id);
      return {
        id: m.id,
        name: m.name,
        model: m.model,
        nozzleMm: m.nozzleMm,
        bedXMm: m.bedXMm,
        bedYMm: m.bedYMm,
        powerKw: m.avgPowerKw,
        costPerHourUsd: machineCost(m),
        busy: job ? { jobId: job.id, recipeName: job.recipeName, startedAt: job.startedAt } : null,
      };
    }),
    /** R3: recipes printed lately (current version of each), most recent first, for the picker. */
    recentRecipeIds: await recentRecipes(db, recipeRows),
    filaments,
  };
}

/** Every filament with what is left, today's average cost per gram and the Low flag (Start, recipe). */
export async function filamentChoices(db: Db) {
  const [rows, { lowFilamentG }] = await Promise.all([
    db
      .select({
        id: stockItems.id,
        name: stockItems.name,
        material: stockItems.material,
        color: stockItems.color,
        reorderLevel: stockItems.reorderLevel,
      })
      .from(stockItems)
      .where(and(eq(stockItems.type, "filament"), isNull(stockItems.deletedAt)))
      .orderBy(asc(stockItems.name)),
    appDefaults(db),
  ]);
  return Promise.all(
    rows.map(async ({ reorderLevel, ...f }) => {
      const grams = await onHand(db, f.id);
      return {
        ...f,
        costPerGramUsd: await currentAverage(db, f.id),
        onHand: grams,
        low: isLow({ type: "filament", onHand: grams, reorderLevel }, lowFilamentG),
      };
    }),
  );
}

async function recentRecipes(db: Db, current: { id: number; recipeGroup: string }[]) {
  const rows = await db
    .select({ group: recipes.recipeGroup })
    .from(printJobs)
    .innerJoin(recipes, eq(recipes.id, printJobs.recipeId))
    .where(isNull(printJobs.deletedAt))
    .orderBy(desc(printJobs.startedAt))
    .limit(40);
  const ids: number[] = [];
  for (const r of rows) {
    const id = current.find((c) => c.recipeGroup === r.group)?.id;
    if (id != null && !ids.includes(id)) ids.push(id);
    if (ids.length === 5) break;
  }
  return ids;
}

export type StartInput = {
  recipeId: number;
  machineId: number;
  filamentId: number;
  secondFilamentId: number | null;
  /** With two filaments (a manual colour change): grams of the first; the second gets the rest (D10). */
  firstFilamentGrams: number | null;
  /**
   * Filament per part, in print order (Dec 4). When set it replaces the fields above: each
   * filament's grams are added up into one job line.
   */
  parts?: { filamentId: number; grams: number }[] | null;
  /** Plates to print in a row (Dec 15): this one plus `plates - 1` kept as "left" on the job. */
  plates?: number | null;
  /** "Print again" of this job: its plates left move to the new job. */
  againOf?: number | null;
  /** Product or part per item on the plate (Dec 15), by product id: changes the item itself. */
  kinds?: Record<number, "product" | "part">;
  /**
   * Colour of the pieces (Dec 28), one for the plate: the stock they go to at Finish. Left out =
   * the filaments' colours ("Black + Red"); "" = no colour.
   */
  colour?: string | null;
  /**
   * When the print really started (Joe, Dec 30), for prints logged after the fact. Empty = now.
   * Finish then dates the print to this start + its print time, not to the moment it is logged.
   */
  printedOn?: Date | null;
  userId?: number;
};

/** A "Printed on" this far ahead of now is refused (clocks a few minutes apart are fine). */
const PRINTED_ON_SLACK_MS = 5 * 60_000;

/** D33/D34: Start inserts the job with no finished_at and snapshots today's inputs (rule 4). */
export async function startJob(db: Db, input: StartInput, now = new Date()): Promise<number> {
  return db.transaction((tx) => startJobIn(tx, input, now));
}

/** Start inside the caller's transaction (Start-from-file saves the recipe in the same one). */
export async function startJobIn(tx: Tx, input: StartInput, now = new Date()): Promise<number> {
  {
    if (input.printedOn && input.printedOn.getTime() > now.getTime() + PRINTED_ON_SLACK_MS)
      throw new PrintError("Printed on can't be in the future.", undefined, "printedOn");
    const startedAt = input.printedOn ?? now;
    const [r] = await tx
      .select()
      .from(recipes)
      .where(and(eq(recipes.id, input.recipeId), isNull(recipes.deletedAt)));
    if (!r) throw new PrintError("That recipe no longer exists.");
    if (!r.isCurrent) throw new PrintError("That's an old recipe version. Choose the current one.");
    const [m] = await tx
      .select()
      .from(machines)
      .where(and(eq(machines.id, input.machineId), isNull(machines.deletedAt)));
    if (!m || m.type !== "printer" || m.status !== "active") throw new PrintError("Choose an active printer.");
    const [running] = await tx
      .select({ id: printJobs.id })
      .from(printJobs)
      .where(and(eq(printJobs.machineId, m.id), isNull(printJobs.finishedAt), isNull(printJobs.deletedAt)));
    if (running) throw new PrintError(`${m.name} is busy. Finish its current print first.`);

    const items = await tx
      .select()
      .from(recipeItems)
      .where(and(eq(recipeItems.recipeId, r.id), isNull(recipeItems.deletedAt)))
      .orderBy(asc(recipeItems.id));
    if (items.length === 0) throw new PrintError("That recipe has no items.");
    const gone = await tx
      .select({ name: products.name })
      .from(products)
      .where(
        and(
          inArray(
            products.id,
            items.map((i) => i.productId),
          ),
          isNotNull(products.deletedAt),
        ),
      );
    if (gone.length) throw new PrintError(`${gone[0]!.name} was deleted. Restore it in Change history to print it.`);
    for (const it of items) {
      const kind = input.kinds?.[it.productId];
      if (kind) await setProductKind(tx, it.productId, kind, input.userId);
    }
    const plateGrams = r.gramsOverride ?? r.totalGrams;
    if (plateGrams == null) throw new PrintError("That recipe has no grams. Set actual grams on the recipe.");

    let split: { filamentId: number; grams: number }[] = [{ filamentId: input.filamentId, grams: plateGrams }];
    let gramsEdited = false;
    if (input.parts?.length) {
      if (input.parts.some((p) => !(p.grams > 0))) throw new PrintError("Every filament needs its grams.");
      split = gramsByFilament(input.parts);
      const planned = splitOf(r);
      gramsEdited =
        input.parts.length !== planned.length ||
        input.parts.some((p, i) => Math.abs(p.grams - planned[i]!.grams) > 0.01);
      // The first time filaments are chosen for a split, the recipe keeps them for next time.
      if (planned.length > 1 && !gramsEdited && planned.every((l) => l.filamentId == null))
        await saveFilamentSplit(
          tx,
          r.id,
          planned.map((l, i) => ({ ...l, filamentId: input.parts![i]!.filamentId })),
          { reason: "Filaments chosen at Start print" },
        );
    } else if (input.secondFilamentId != null) {
      if (input.secondFilamentId === input.filamentId) throw new PrintError("Choose two different filaments.");
      const first = input.firstFilamentGrams;
      if (first == null || first <= 0 || first >= plateGrams)
        throw new PrintError(`Enter the first filament's grams, between 0 and ${plateGrams} g.`);
      split[0]!.grams = first;
      split.push({ filamentId: input.secondFilamentId, grams: plateGrams - first });
    }
    for (const s of split) {
      const [f] = await tx
        .select({ type: stockItems.type })
        .from(stockItems)
        .where(and(eq(stockItems.id, s.filamentId), isNull(stockItems.deletedAt)));
      if (f?.type !== "filament") throw new PrintError("Choose a filament.");
    }

    const colour =
      input.colour === undefined
        ? await filamentColours(
            tx,
            split.map((x) => x.filamentId),
          )
        : cleanColour(input.colour);
    const live = await liveInputs(tx);
    const totalPieces = items.reduce((t, i) => t + i.qtyOnPlate, 0);
    const [job] = await tx
      .insert(printJobs)
      .values({
        recipeId: r.id,
        machineId: m.id,
        startedAt,
        estimatedSeconds: r.estimatedSeconds,
        electricityKwhPriceUsd: live.kwhPriceUsd,
        printerPowerKw: m.avgPowerKw,
        machineCostPerHourUsd: machineCost(m),
        failureMethod: live.method,
        failureAllowancePct: r.wasteAllowancePctOverride ?? live.allowancePct,
        recipeOverrides: {
          gramsOverride: r.gramsOverride,
          wasteAllowancePctOverride: r.wasteAllowancePctOverride,
          labourMinutes: r.labourMinutes,
          // Filament per part as started, so "Print again" can fill it in (Dec 15).
          parts: input.parts?.length ? input.parts.map((p) => ({ filamentId: p.filamentId, grams: p.grams })) : null,
          ...(input.plates && input.plates > 1 ? { platesLeft: input.plates - 1 } : {}),
          ...(input.printedOn ? { printedOn: true } : {}),
        },
      })
      .returning({ id: printJobs.id })
      .catch((e: unknown) => {
        // F-03: the partial unique index is the last line of defence against a double Start.
        if ((e as { cause?: { code?: string } }).cause?.code === "23505")
          throw new PrintError(`${m.name} is busy. Finish its current print first.`);
        throw e;
      });
    await tx.insert(printJobItems).values(
      items.map((i) => ({
        printJobId: job!.id,
        productId: i.productId,
        qtyPlanned: i.qtyOnPlate,
        color: colour,
        gramsPerPiece: i.gramsPerPiece,
        labourMinutesPerUnit: labourMinutesPerPiece(r.labourMinutes, totalPieces),
      })),
    );
    for (const s of split) {
      await tx.insert(printJobFilaments).values({
        printJobId: job!.id,
        filamentId: s.filamentId,
        gramsUsed: s.grams,
        gramsSource: r.gramsOverride != null || gramsEdited ? "override" : "recipe_estimate",
        costPerGramUsd: await currentAverage(tx, s.filamentId),
      });
    }
    if (input.againOf != null) await clearPlatesLeft(tx, input.againOf);
    return job!.id;
  }
}

/** The pieces' colour from the filaments used, in print order: "Black", "Black + Red" (Dec 28). */
async function filamentColours(tx: Tx, filamentIds: number[]): Promise<string | null> {
  if (!filamentIds.length) return null;
  const rows = await tx
    .select({ id: stockItems.id, color: stockItems.color })
    .from(stockItems)
    .where(inArray(stockItems.id, filamentIds));
  return filamentColourName(filamentIds.map((id) => rows.find((r) => r.id === id)?.color ?? null));
}

/** Plates still to print after this job (Start "Plates", Dec 15); 0 when none. */
export function platesLeft(job: { recipeOverrides: Record<string, unknown> | null }): number {
  const n = job.recipeOverrides?.platesLeft;
  return typeof n === "number" && n > 0 ? n : 0;
}

async function clearPlatesLeft(tx: Tx, jobId: number) {
  const [j] = await tx
    .select({ recipeOverrides: printJobs.recipeOverrides })
    .from(printJobs)
    .where(eq(printJobs.id, jobId));
  if (!j || !platesLeft(j)) return;
  const { platesLeft: _n, ...rest } = j.recipeOverrides!;
  await tx.update(printJobs).set({ recipeOverrides: rest }).where(eq(printJobs.id, jobId));
}

/**
 * Finish, and when the Start asked for more plates and Joe says they're all printed, log the rest
 * as copies in the same go (Joe, Dec 15: "give me the option to finish all of them").
 */
export async function finishAll(db: Db, jobId: number, input: FinishFormInput, now = new Date()) {
  // One transaction (audit Dec 30): a failure logging the copies no longer leaves the print finished
  // while the screen says nothing was recorded.
  return db.transaction(async (tx) => {
    const result = await finishJobIn(tx, jobId, input, now);
    const job = (await getJob(tx, jobId))!;
    const left = platesLeft(job);
    if (left > 0) {
      await logCopiesIn(tx, jobId, left);
      await clearPlatesLeft(tx, jobId);
    }
    return result;
  });
}

/**
 * Start from a .gcode file (Joe, Nov 26): the file becomes a recipe (or a new version of one)
 * only if the print starts. Both happen in one transaction, so a refused Start saves nothing.
 */
export async function startJobFromFile(
  db: Db,
  input: { recipe: ImportInput; start: Omit<StartInput, "recipeId"> },
  now = new Date(),
): Promise<{ jobId: number; recipeId: number }> {
  const prepared = await prepareImport(db, input.recipe);
  return db.transaction(async (tx) => {
    const r = await saveImport(tx, prepared, input.start.userId);
    const jobId = await startJobIn(tx, { ...input.start, recipeId: r.id }, now);
    return { jobId, recipeId: r.id };
  });
}

export async function getJob(db: Db | Tx, id: number) {
  const [row] = await db
    .select({ job: printJobs, recipe: recipes, machine: machines })
    .from(printJobs)
    .innerJoin(recipes, eq(recipes.id, printJobs.recipeId))
    .innerJoin(machines, eq(machines.id, printJobs.machineId))
    .where(and(eq(printJobs.id, id), isNull(printJobs.deletedAt)));
  if (!row) return null;
  const [items, filaments] = await Promise.all([
    db
      .select({
        line: printJobItems,
        productName: products.name,
        productVariant: products.variant,
        productKind: products.kind,
      })
      .from(printJobItems)
      .innerJoin(products, eq(products.id, printJobItems.productId))
      .where(and(eq(printJobItems.printJobId, id), isNull(printJobItems.deletedAt)))
      .orderBy(asc(printJobItems.id)),
    db
      .select({ line: printJobFilaments, name: stockItems.name, emptySpoolWeightG: stockItems.emptySpoolWeightG })
      .from(printJobFilaments)
      .innerJoin(stockItems, eq(stockItems.id, printJobFilaments.filamentId))
      .where(and(eq(printJobFilaments.printJobId, id), isNull(printJobFilaments.deletedAt)))
      .orderBy(asc(printJobFilaments.id)),
  ]);
  return { ...row.job, recipe: row.recipe, machine: row.machine, items, filaments };
}

/**
 * "Print again" (Joe, Dec 15): what Start fills in from an old job. A reprint is always a new job
 * on the recipe's current version; the old job, its cost and history are never touched.
 */
export async function printAgain(db: Db, jobId: number) {
  const job = await getJob(db, jobId);
  if (!job) return null;
  const [current] = await db
    .select()
    .from(recipes)
    .where(
      and(eq(recipes.recipeGroup, job.recipe.recipeGroup), eq(recipes.isCurrent, true), isNull(recipes.deletedAt)),
    );
  const forFinish = jobForFinish(job);
  const stored = job.recipeOverrides?.parts;
  const plan = current
    ? printAgainPlan({
        sameVersion: current.id === job.recipe.id,
        split: splitOf(current),
        jobParts: Array.isArray(stored) ? (stored as { filamentId: number; grams: number }[]) : null,
        jobLines: job.filaments.map((f) => ({
          filamentId: f.line.filamentId,
          grams: forFinish.filaments.find((x) => x.id === f.line.id)?.plannedGrams ?? f.line.gramsUsed,
        })),
      })
    : null;
  return {
    jobId: job.id,
    machineId: job.machineId,
    recipeName: job.recipe.name,
    oldVersion: job.recipe.version,
    recipeId: current?.id ?? null,
    version: current?.version ?? null,
    parts: plan?.parts ?? null,
    filamentId: plan?.filamentId ?? null,
    /** Plates still to print from that job's Start; they move to the new one. */
    platesLeft: platesLeft(job),
  };
}

export type PrintAgain = NonNullable<Awaited<ReturnType<typeof printAgain>>>;

export type Job = NonNullable<Awaited<ReturnType<typeof getJob>>>;

/** Colours Finish and Edit offer per product (Dec 28): the print's own, its filaments', the product's. */
export async function jobColourChoices(db: Db, job: Job): Promise<Record<number, string[]>> {
  const fil = await db
    .select({ color: stockItems.color })
    .from(stockItems)
    .where(inArray(stockItems.id, job.filaments.length ? job.filaments.map((f) => f.line.filamentId) : [-1]));
  const out: Record<number, string[]> = {};
  for (const i of job.items) {
    if (out[i.line.productId]) continue;
    const own = (await colourBuckets(db, i.line.productId)).map((b) => b.colour);
    const all = [i.line.color, filamentColourName(fil.map((f) => f.color)), ...fil.map((f) => f.color), ...own];
    const seen = new Set<string>();
    out[i.line.productId] = all.filter(
      (c): c is string => !!c && !seen.has(c.toLowerCase()) && !!seen.add(c.toLowerCase()),
    );
  }
  return out;
}

/** Planned grams per filament line, before stopped-at % (what Start put in grams_used). */
function plannedGrams(job: Job, lineId: number): number {
  // While printing, grams_used holds what Start planned for the line, including grams typed at Start
  // on a one-filament plate (audit Dec 30: those were replaced by the file's grams at Finish).
  const line = job.filaments.find((f) => f.line.id === lineId)!;
  if (!job.finishedAt) return line.line.gramsUsed;
  // Finished: Finish stored each line's plan, since grams_used now holds what was used.
  const stored = (job.recipeOverrides?.plannedSplit as Record<string, number> | undefined)?.[String(lineId)];
  if (stored != null) return stored;
  // Prints finished before plannedSplit was kept.
  const plate = (job.recipeOverrides?.gramsOverride as number | null | undefined) ?? job.recipe.totalGrams ?? 0;
  return job.filaments.length === 1 ? plate : line.line.gramsUsed;
}

/**
 * The plate's parts in print order on this job's filament lines (Joe, Dec 30), for a print that
 * stopped early: the filament per part sent at Start, else (before Dec 15) the lines in order.
 */
function partsInOrder(job: Job): { lineId: number; grams: number }[] | null {
  if (job.filaments.length < 2) return null;
  const stored = job.recipeOverrides?.parts;
  if (Array.isArray(stored) && stored.length) {
    const out: { lineId: number; grams: number }[] = [];
    for (const p of stored as { filamentId: number; grams: number }[]) {
      const line = job.filaments.find((f) => f.line.filamentId === p.filamentId);
      if (!line || typeof p.grams !== "number") return null;
      out.push({ lineId: line.line.id, grams: p.grams });
    }
    return out;
  }
  // A second colour added by hand: the first filament prints first.
  return job.filaments.map((f) => ({ lineId: f.line.id, grams: plannedGrams(job, f.line.id) }));
}

export function jobForFinish(job: Job): JobForFinish {
  return {
    kwhPriceUsd: job.electricityKwhPriceUsd,
    powerKw: job.printerPowerKw,
    machineCostPerHourUsd: job.machineCostPerHourUsd,
    method: job.failureMethod ?? "allowance",
    allowancePct: job.failureAllowancePct ?? 12,
    filaments: job.filaments.map((f) => ({
      id: f.line.id,
      plannedGrams: plannedGrams(job, f.line.id),
      costPerGramUsd: f.line.costPerGramUsd,
      fromOverride: job.recipeOverrides?.gramsOverride != null,
    })),
    parts: partsInOrder(job),
    items: job.items.map((i) => ({
      id: i.line.id,
      qtyPlanned: i.line.qtyPlanned,
      gramsPerPiece: i.line.gramsPerPiece,
    })),
  };
}

/** Good pieces can't be more than were on the plate (audit Dec 30: "6 of 5" was quietly saved as 5). */
function checkGood(job: Job, input: FinishFormInput) {
  for (const i of job.items) {
    const g = input.good[i.line.id];
    if (g != null && g > i.line.qtyPlanned)
      throw new PrintError(
        `Only ${i.line.qtyPlanned} ${i.productName} ${i.line.qtyPlanned === 1 ? "was" : "were"} on the plate.`,
        undefined,
        `good-${i.line.id}`,
      );
  }
}

export type FinishFormInput = {
  hours: number;
  hoursSource: "gcode_estimate" | "confirmed" | "entered";
  stoppedAtPct: number;
  powerCut: boolean;
  failureReason: string | null;
  good: Record<number, number>;
  weighed: Record<number, number | null>;
  /** Edit only: the product each plate line goes to stock as (line id → product id), when changed. */
  products?: Record<number, number>;
  /** Colour per plate line (line id → colour, "" = no colour), when changed (Dec 28). */
  colours?: Record<number, string | null>;
  /** Edit only: the filament each filament line was really printed with (line id → stock item id). */
  filaments?: Record<number, number>;
};

/** A filament's weighted average cost per gram at a moment (the price a print started then saw). */
async function averageAt(tx: Tx, filamentId: number, at: Date): Promise<number | null> {
  const cols = { avg: stockMovements.avgUnitCostAfterUsd };
  const base = and(
    eq(stockMovements.stockItemId, filamentId),
    isNull(stockMovements.deletedAt),
    isNotNull(stockMovements.avgUnitCostAfterUsd),
  );
  const [before] = await tx
    .select(cols)
    .from(stockMovements)
    .where(and(base, lte(stockMovements.movedAt, at)))
    .orderBy(desc(stockMovements.movedAt), desc(stockMovements.id))
    .limit(1);
  if (before?.avg != null) return before.avg;
  // Bought only after the print: its first price.
  const [after] = await tx
    .select(cols)
    .from(stockMovements)
    .where(base)
    .orderBy(asc(stockMovements.movedAt), asc(stockMovements.id))
    .limit(1);
  return after?.avg ?? null;
}

/** Finished stock item for a product or part in the pieces' colour (Dec 28), created on first use. */
async function productStockItem(tx: Tx, line: { productId: number; color: string | null }): Promise<number> {
  return (await colourItem(tx, line.productId, line.color))!;
}

/**
 * Finish (D20, D23, D33): completes the job once, fills any input that was missing at Start from
 * today's values, then writes one −movement per filament and one +movement per item with good pieces.
 * Refuses to save while cost inputs are still missing, naming each one.
 */
export async function finishJob(db: Db, jobId: number, input: FinishFormInput, now = new Date()) {
  return db.transaction((tx) => finishJobIn(tx, jobId, input, now));
}

async function finishJobIn(tx: Tx, jobId: number, input: FinishFormInput, now: Date) {
  {
    await tx.select({ id: printJobs.id }).from(printJobs).where(eq(printJobs.id, jobId)).for("update");
    let job = await getJob(tx, jobId);
    if (!job) throw new PrintError("That print no longer exists.");
    if (job.finishedAt) throw new PrintError("This print is already finished. Edit it instead.");

    // Fill gaps left at Start (e.g. electricity price set afterwards). Known snapshots are never changed.
    const live = await liveInputs(tx);
    const fill: Partial<typeof printJobs.$inferInsert> = {};
    if (job.electricityKwhPriceUsd == null && live.kwhPriceUsd != null) fill.electricityKwhPriceUsd = live.kwhPriceUsd;
    if (job.printerPowerKw == null && job.machine.avgPowerKw != null) fill.printerPowerKw = job.machine.avgPowerKw;
    if (job.machineCostPerHourUsd == null && machineCost(job.machine) != null)
      fill.machineCostPerHourUsd = machineCost(job.machine);
    if (Object.keys(fill).length) await tx.update(printJobs).set(fill).where(eq(printJobs.id, jobId));
    for (const f of job.filaments) {
      if (f.line.costPerGramUsd != null) continue;
      const avg = await currentAverage(tx, f.line.filamentId);
      if (avg != null)
        await tx.update(printJobFilaments).set({ costPerGramUsd: avg }).where(eq(printJobFilaments.id, f.line.id));
    }
    for (const line of job.items) {
      const c = input.colours?.[line.line.id];
      if (c === undefined || sameColour(c, line.line.color)) continue;
      await tx
        .update(printJobItems)
        .set({ color: cleanColour(c) })
        .where(eq(printJobItems.id, line.line.id));
    }
    job = (await getJob(tx, jobId))!;
    checkGood(job, input);

    const planned = jobForFinish(job);
    const result = computeFinish(planned, input);
    if (!result.complete)
      throw new PrintError(`Cost can't be worked out yet. Add ${missingText(result.missing)}.`, result.missing);
    // A print logged after the fact ("Printed on" at Start) ends at its start + print time, not now.
    const backdated = job.recipeOverrides?.printedOn === true;
    const finishedAt = backdated
      ? new Date(Math.min(now.getTime(), job.startedAt.getTime() + input.hours * 3_600_000))
      : now;

    await tx
      .update(printJobs)
      .set({
        finishedAt,
        hours: input.hours,
        hoursSource: input.hoursSource,
        stoppedAtPct: input.stoppedAtPct,
        powerCut: input.powerCut,
        failureReason: input.failureReason,
        jobCostUsd: result.total,
        wasteCostUsd: result.wasteTotal,
        updatedAt: now,
        recipeOverrides: {
          ...job.recipeOverrides,
          plannedSplit: Object.fromEntries(planned.filaments.map((f) => [String(f.id), f.plannedGrams])),
        },
      })
      .where(eq(printJobs.id, jobId));
    await writeLines(tx, job, result, finishedAt);
    // Movements dated in the past: put every average back in time order (like Log again).
    if (backdated)
      for (const id of new Set(
        (
          await tx
            .select({ id: stockMovements.stockItemId })
            .from(stockMovements)
            .where(and(eq(stockMovements.printJobId, jobId), isNull(stockMovements.deletedAt)))
        ).map((r) => r.id),
      ))
        await replayAverages(tx, id);
    return result;
  }
}

async function writeLines(tx: Tx, job: Job, result: Extract<FinishResult, { complete: true }>, at: Date) {
  for (const f of result.filaments) {
    const line = job.filaments.find((l) => l.line.id === f.id)!;
    await tx
      .update(printJobFilaments)
      .set({ gramsUsed: f.grams, gramsSource: f.source, weighedGrams: f.weighedGrams, updatedAt: at })
      .where(eq(printJobFilaments.id, f.id));
    if (f.grams > 0)
      await recordMovement(tx, {
        stockItemId: line.line.filamentId,
        amount: -f.grams,
        reason: "print",
        movedAt: at,
        printJobId: job.id,
        printJobFilamentId: f.id,
      });
  }
  for (const it of result.items) {
    const line = job.items.find((l) => l.line.id === it.id)!;
    await tx
      .update(printJobItems)
      .set({
        qtyGood: it.good,
        gramsShare: it.gramsShare,
        costShareUsd: it.costShare,
        unitCostUsd: it.unitCost,
        wasteCostUsd: it.wasteCost,
        updatedAt: at,
      })
      .where(eq(printJobItems.id, it.id));
    if (it.good > 0 && it.unitCost != null)
      await recordMovement(tx, {
        stockItemId: await productStockItem(tx, line.line),
        amount: it.good,
        reason: "print",
        movedAt: at,
        printJobId: job.id,
        printJobItemId: it.id,
        unitCostUsd: it.unitCost,
        labourMinutesPerUnit: line.line.labourMinutesPerUnit,
      });
  }
  // R4: finished pieces go to the open orders that need them, due soonest first.
  for (const productId of new Set(job.items.map((l) => l.line.productId))) await allocate(tx, productId);
}

/** Most copies "Log again" makes in one go. */
export const MAX_COPIES = 50;

/**
 * "Log again ×N" (Joe, Dec 15): N finished copies of a finished print, for plates printed but not
 * logged. Each copy has the same recipe version, printer, filaments, grams, time, good pieces and
 * cost snapshots, and moves stock like its own Finish. Copies sit back to back just before the
 * original, so the printer's hours don't overlap. Each copy is an ordinary print (edit, delete).
 */
export async function logCopies(db: Db, jobId: number, copies: number): Promise<number[]> {
  if (!Number.isInteger(copies) || copies < 1 || copies > MAX_COPIES)
    throw new PrintError(`Enter how many times, from 1 to ${MAX_COPIES}.`);
  return db.transaction((tx) => logCopiesIn(tx, jobId, copies));
}

async function logCopiesIn(tx: Tx, jobId: number, copies: number): Promise<number[]> {
  {
    const job = await getJob(tx, jobId);
    if (!job) throw new PrintError("That print no longer exists.");
    if (!job.finishedAt || job.hours == null) throw new PrintError("Finish this print first, then log it again.");
    const gone = await tx
      .select({ name: products.name })
      .from(products)
      .where(
        and(
          inArray(
            products.id,
            job.items.map((i) => i.line.productId),
          ),
          isNotNull(products.deletedAt),
        ),
      );
    if (gone.length) throw new PrintError(`${gone[0]!.name} was deleted. Restore it in Change history first.`);

    const ms = job.hours * 3_600_000;
    const ids: number[] = [];
    const touched = new Set<number>();
    for (let k = 1; k <= copies; k++) {
      const finishedAt = new Date(job.startedAt.getTime() - (k - 1) * ms);
      const startedAt = new Date(finishedAt.getTime() - ms);
      const {
        id: _id,
        createdAt: _c,
        updatedAt: _u,
        deletedAt: _d,
        recipe: _r,
        machine: _m,
        items,
        filaments,
        ...row
      } = job;
      const { platesLeft: _left, plannedSplit: _ps, ...overrides } = job.recipeOverrides ?? {};
      const base = { ...overrides, copyOf: job.id };
      const [copy] = await tx
        .insert(printJobs)
        .values({ ...row, startedAt, finishedAt, recipeOverrides: base })
        .returning({ id: printJobs.id });
      const planned: Record<string, number> = {};
      const oldPlanned = (job.recipeOverrides?.plannedSplit ?? {}) as Record<string, number>;
      for (const f of filaments) {
        const [line] = await tx
          .insert(printJobFilaments)
          .values({
            printJobId: copy!.id,
            filamentId: f.line.filamentId,
            gramsUsed: f.line.gramsUsed,
            gramsSource: f.line.gramsSource,
            weighedGrams: f.line.weighedGrams,
            costPerGramUsd: f.line.costPerGramUsd,
          })
          .returning({ id: printJobFilaments.id });
        if (oldPlanned[String(f.line.id)] != null) planned[String(line!.id)] = oldPlanned[String(f.line.id)]!;
        if (f.line.gramsUsed > 0) {
          await recordMovement(tx, {
            stockItemId: f.line.filamentId,
            amount: -f.line.gramsUsed,
            reason: "print",
            movedAt: finishedAt,
            printJobId: copy!.id,
            printJobFilamentId: line!.id,
          });
          touched.add(f.line.filamentId);
        }
      }
      if (Object.keys(planned).length)
        await tx
          .update(printJobs)
          .set({ recipeOverrides: { ...base, plannedSplit: planned } })
          .where(eq(printJobs.id, copy!.id));
      for (const i of items) {
        const [line] = await tx
          .insert(printJobItems)
          .values({
            printJobId: copy!.id,
            productId: i.line.productId,
            qtyPlanned: i.line.qtyPlanned,
            color: i.line.color,
            qtyGood: i.line.qtyGood,
            gramsPerPiece: i.line.gramsPerPiece,
            gramsShare: i.line.gramsShare,
            costShareUsd: i.line.costShareUsd,
            unitCostUsd: i.line.unitCostUsd,
            wasteCostUsd: i.line.wasteCostUsd,
            labourMinutesPerUnit: i.line.labourMinutesPerUnit,
          })
          .returning({ id: printJobItems.id });
        if ((i.line.qtyGood ?? 0) > 0 && i.line.unitCostUsd != null) {
          const stockItemId = await productStockItem(tx, i.line);
          await recordMovement(tx, {
            stockItemId,
            amount: i.line.qtyGood!,
            reason: "print",
            movedAt: finishedAt,
            printJobId: copy!.id,
            printJobItemId: line!.id,
            unitCostUsd: i.line.unitCostUsd,
            labourMinutesPerUnit: i.line.labourMinutesPerUnit,
          });
          touched.add(stockItemId);
        }
      }
      ids.push(copy!.id);
    }
    // Copies are dated before today's later movements: put every average back in time order.
    for (const id of touched) await replayAverages(tx, id);
    for (const productId of new Set(job.items.map((l) => l.line.productId))) await allocate(tx, productId);
    return ids;
  }
}

/**
 * D13 edit of a finished print: same snapshots, recomputed lines, every changed field logged,
 * linked stock movements updated in the same transaction and averages replayed (plan §3.10).
 */
export async function editFinishedJob(db: Db, jobId: number, input: FinishFormInput, userId?: number) {
  return db.transaction(async (tx) => {
    const job = await getJob(tx, jobId);
    if (!job) throw new PrintError("That print no longer exists.");
    if (!job.finishedAt) throw new PrintError("This print isn't finished yet.");
    checkGood(job, input);
    const log = { userId };
    const touched = new Set<number>();
    // Another filament (audit Dec 30): the line moves to it at its average cost when the print
    // started (rule 4 snapshot), and the stock movement follows below.
    for (const line of job.filaments) {
      const to = input.filaments?.[line.line.id];
      if (to == null || to === line.line.filamentId) continue;
      const [f] = await tx
        .select({ type: stockItems.type })
        .from(stockItems)
        .where(and(eq(stockItems.id, to), isNull(stockItems.deletedAt)));
      if (f?.type !== "filament")
        throw new PrintError("That filament no longer exists. Pick another.", undefined, `filament-${line.line.id}`);
      if (
        job.filaments.some(
          (o) => o.line.id !== line.line.id && (input.filaments?.[o.line.id] ?? o.line.filamentId) === to,
        )
      )
        throw new PrintError(
          "This print already has that filament on another line.",
          undefined,
          `filament-${line.line.id}`,
        );
      const costPerGramUsd = await averageAt(tx, to, job.startedAt);
      if (costPerGramUsd == null)
        throw new PrintError(
          "That filament has no purchase yet, so it has no price.",
          undefined,
          `filament-${line.line.id}`,
        );
      touched.add(line.line.filamentId);
      await updateLogged(tx, printJobFilaments, line.line.id, { filamentId: to, costPerGramUsd }, log);
      // The parts in print order follow the filament, so a stopped print still charges them in order.
      const parts = job.recipeOverrides?.parts;
      if (Array.isArray(parts)) {
        const from = line.line.filamentId;
        const next = (parts as { filamentId: number; grams: number }[]).map((p) =>
          p.filamentId === from ? { ...p, filamentId: to } : p,
        );
        job.recipeOverrides = { ...job.recipeOverrides, parts: next };
        await tx.update(printJobs).set({ recipeOverrides: job.recipeOverrides }).where(eq(printJobs.id, jobId));
      }
      line.line.filamentId = to;
      line.line.costPerGramUsd = costPerGramUsd;
    }
    const result = computeFinish(jobForFinish(job), input);
    if (!result.complete) throw new PrintError(`Cost can't be worked out. Add ${missingText(result.missing)}.`);
    // Products whose stock this edit can change: the old ones and any new ones (for reservations).
    const affected = new Set(job.items.map((l) => l.line.productId));
    for (const line of job.items) {
      const to = input.products?.[line.line.id];
      if (to == null || to === line.line.productId) continue;
      const [p] = await tx
        .select({ id: products.id })
        .from(products)
        .where(and(eq(products.id, to), isNull(products.deletedAt)));
      if (!p) throw new PrintError("That product no longer exists. Pick another.");
      touched.add(await productStockItem(tx, line.line));
      await updateLogged(tx, printJobItems, line.line.id, { productId: to }, log);
      line.line.productId = to;
      affected.add(to);
    }
    // Another colour: the good pieces move to the product's stock in that colour (Dec 28).
    for (const line of job.items) {
      const c = input.colours?.[line.line.id];
      if (c === undefined || sameColour(c, line.line.color)) continue;
      touched.add(await productStockItem(tx, line.line));
      await updateLogged(tx, printJobItems, line.line.id, { color: cleanColour(c) }, log);
      line.line.color = cleanColour(c);
    }
    await updateLogged(
      tx,
      printJobs,
      jobId,
      {
        hours: input.hours,
        hoursSource: input.hoursSource,
        stoppedAtPct: input.stoppedAtPct,
        powerCut: input.powerCut,
        failureReason: input.failureReason,
        jobCostUsd: result.total,
        wasteCostUsd: result.wasteTotal,
      },
      log,
    );
    for (const f of result.filaments) {
      const line = job.filaments.find((l) => l.line.id === f.id)!;
      await updateLogged(
        tx,
        printJobFilaments,
        f.id,
        { gramsUsed: f.grams, gramsSource: f.source, weighedGrams: f.weighedGrams },
        log,
      );
      await syncMovement(tx, { printJobFilamentId: f.id }, line.line.filamentId, -f.grams, null, null, job, log);
      touched.add(line.line.filamentId);
    }
    for (const it of result.items) {
      const line = job.items.find((l) => l.line.id === it.id)!;
      await updateLogged(
        tx,
        printJobItems,
        it.id,
        {
          qtyGood: it.good,
          gramsShare: it.gramsShare,
          costShareUsd: it.costShare,
          unitCostUsd: it.unitCost,
          wasteCostUsd: it.wasteCost,
        },
        log,
      );
      const stockId = await productStockItem(tx, line.line);
      await syncMovement(
        tx,
        { printJobItemId: it.id },
        stockId,
        it.unitCost == null ? 0 : it.good,
        it.unitCost,
        line.line.labourMinutesPerUnit,
        job,
        log,
      );
      touched.add(stockId);
    }
    for (const id of touched) await replayAverages(tx, id);
    for (const productId of affected) await fitColourReservations(tx, productId, userId);
    for (const productId of affected) await allocate(tx, productId, userId);
    return result;
  });
}

/**
 * What deleting a print (or moving its pieces to another product) does to stock, for the confirm:
 * per product, the good pieces it added, how many are still on hand, and how many are reserved.
 */
export async function printStockImpact(db: Db, jobId: number) {
  const job = await getJob(db, jobId);
  if (!job?.finishedAt) return [];
  const out: { productId: number; name: string; added: number; onHand: number; reserved: number; gone: number }[] = [];
  for (const i of job.items) {
    const added = i.line.qtyGood ?? 0;
    if (added <= 0) continue;
    const b = (await colourBuckets(db, i.line.productId)).find((x) => sameColour(x.colour, i.line.color));
    const t = await productTotals(db, i.line.productId);
    const onHandNow = Number(b?.onHand ?? 0);
    const label = i.productVariant ? `${i.productName} (${i.productVariant})` : i.productName;
    out.push({
      productId: i.line.productId,
      name: i.line.color ? `${label} · ${i.line.color}` : label,
      added,
      onHand: onHandNow,
      // Reserved pieces of the product that these could be holding (its colour, or any colour).
      reserved: Math.min(t.reserved, Math.max(0, onHandNow)),
      gone: Math.max(0, added - Math.max(0, onHandNow)),
    });
  }
  return out;
}

/**
 * Delete a print (D13 soft delete, restorable from Change history). A running print is simply
 * cancelled. A finished one takes back the pieces it added and gives back the filament it used, in
 * one transaction; reservations that no longer fit are released. Pieces already sold or used make
 * that product's stock go below zero (like assembly parts, D36): the screen warns first.
 */
export async function deleteJob(db: Db, jobId: number, userId?: number, now = new Date()) {
  return db.transaction(async (tx) => {
    await tx.select({ id: printJobs.id }).from(printJobs).where(eq(printJobs.id, jobId)).for("update");
    const job = await getJob(tx, jobId);
    if (!job) throw new PrintError("That print no longer exists.");
    const log = { userId, at: now };
    const moves = await tx
      .select({ id: stockMovements.id, stockItemId: stockMovements.stockItemId })
      .from(stockMovements)
      .where(and(eq(stockMovements.printJobId, jobId), isNull(stockMovements.deletedAt)));
    for (const m of moves) await softDeleteLogged(tx, stockMovements, m.id, log);
    for (const i of job.items) await softDeleteLogged(tx, printJobItems, i.line.id, log);
    for (const f of job.filaments) await softDeleteLogged(tx, printJobFilaments, f.line.id, log);
    await softDeleteLogged(tx, printJobs, jobId, log);
    for (const id of new Set(moves.map((m) => m.stockItemId))) await replayAverages(tx, id);
    for (const productId of new Set(job.items.map((l) => l.line.productId)))
      await fitColourReservations(tx, productId, userId);
  });
}

/**
 * Restore a deleted print (Change history): brings back the print and everything deleted with it
 * (its lines and stock movements share its delete time), then replays averages and reserves again.
 */
export async function restoreDeletedJob(
  tx: Tx,
  jobId: number,
  opts: { userId: number; reason: string },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const [job] = await tx.select().from(printJobs).where(eq(printJobs.id, jobId));
  if (!job) return { ok: false, error: "That print no longer exists." };
  if (!job.deletedAt) return { ok: false, error: "That print isn't deleted any more." };
  if (!job.finishedAt) {
    const [busy] = await tx
      .select({ id: printJobs.id })
      .from(printJobs)
      .where(and(eq(printJobs.machineId, job.machineId), isNull(printJobs.finishedAt), isNull(printJobs.deletedAt)));
    if (busy) return { ok: false, error: `That printer is busy with print #${busy.id}. Finish it first.` };
  }
  const at = job.deletedAt;
  const undelete = async (
    table: typeof printJobs | typeof printJobItems | typeof printJobFilaments | typeof stockMovements,
    ids: number[],
  ) => {
    for (const id of ids) {
      await tx.update(table).set({ deletedAt: null, updatedAt: new Date() }).where(eq(table.id, id));
      await tx.insert(editLog).values({
        tableName: getTableName(table),
        rowId: id,
        field: "deleted_at",
        oldValue: at.toISOString() as never,
        newValue: null,
        reason: opts.reason,
        action: "edit",
        editedBy: opts.userId,
      });
    }
  };
  const ids = async (table: typeof printJobItems | typeof printJobFilaments | typeof stockMovements) =>
    (
      await tx
        .select({ id: table.id })
        .from(table)
        .where(and(eq(table.printJobId, jobId), eq(table.deletedAt, at)))
    ).map((r) => r.id);
  const [items, filaments, moves] = [await ids(printJobItems), await ids(printJobFilaments), await ids(stockMovements)];
  await undelete(printJobs, [jobId]);
  await undelete(printJobItems, items);
  await undelete(printJobFilaments, filaments);
  await undelete(stockMovements, moves);
  const stockIds = await tx
    .select({ id: stockMovements.stockItemId })
    .from(stockMovements)
    .where(inArray(stockMovements.id, moves.length ? moves : [-1]));
  for (const id of new Set(stockIds.map((r) => r.id))) await replayAverages(tx, id);
  const prods = await tx
    .select({ id: printJobItems.productId })
    .from(printJobItems)
    .where(inArray(printJobItems.id, items.length ? items : [-1]));
  for (const p of new Set(prods.map((r) => r.id))) await allocate(tx, p, opts.userId);
  return { ok: true };
}

async function syncMovement(
  tx: Tx,
  link: { printJobFilamentId: number } | { printJobItemId: number },
  stockItemId: number,
  amount: number,
  unitCostUsd: number | null,
  labourMinutesPerUnit: number | null,
  job: Job,
  log: { userId?: number },
) {
  const where =
    "printJobFilamentId" in link
      ? eq(stockMovements.printJobFilamentId, link.printJobFilamentId)
      : eq(stockMovements.printJobItemId, link.printJobItemId);
  const [m] = await tx
    .select()
    .from(stockMovements)
    .where(and(where, isNull(stockMovements.deletedAt)));
  if (m && amount === 0) await softDeleteLogged(tx, stockMovements, m.id, log);
  // stockItemId changes when the line's product was changed: the pieces move to the new product.
  else if (m) await updateLogged(tx, stockMovements, m.id, { amount, unitCostUsd, stockItemId }, log);
  else if (amount !== 0)
    await tx.insert(stockMovements).values({
      stockItemId,
      amount,
      reason: "print",
      movedAt: job.finishedAt!,
      printJobId: job.id,
      ...link,
      unitCostUsd,
      labourMinutesPerUnit,
    });
}

/**
 * Weigh filament (D23): scale readings of every open spool of one filament, minus the empty
 * spool weight each, compared with stock. The difference is one weigh-in adjustment + one movement.
 */
export async function weighFilament(
  db: Db,
  i: { filamentId: number; readings: number[]; emptySpoolG: number; reason: string | null },
  now = new Date(),
) {
  return db.transaction(async (tx) => {
    const [f] = await tx
      .select()
      .from(stockItems)
      .where(and(eq(stockItems.id, i.filamentId), isNull(stockItems.deletedAt)));
    if (f?.type !== "filament") throw new PrintError("Choose a filament.");
    const measured = i.readings.reduce((s, r) => s + Math.max(0, r - i.emptySpoolG), 0);
    const expected = await onHand(tx, f.id);
    const difference = measured - expected;
    const [adj] = await tx
      .insert(adjustments)
      .values({
        type: "weigh_in",
        stockItemId: f.id,
        expected,
        measured,
        spoolsWeighed: i.readings.length,
        difference,
        reason: i.reason,
      })
      .returning();
    if (Math.abs(difference) > 1e-9)
      await recordMovement(tx, {
        stockItemId: f.id,
        amount: difference,
        reason: "weigh_in",
        movedAt: now,
        adjustmentId: adj!.id,
      });
    if (f.emptySpoolWeightG !== i.emptySpoolG)
      await tx.update(stockItems).set({ emptySpoolWeightG: i.emptySpoolG }).where(eq(stockItems.id, f.id));
    return adj!;
  });
}
