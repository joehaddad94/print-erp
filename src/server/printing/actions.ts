"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { db } from "@/db";
import { requireOwner, requireUser } from "@/server/auth/session";
import { f, failure, formValues, validate, type FormState } from "@/server/form";
import { importProblems, importSchema } from "@/server/recipes/schema";
import { ImportError } from "@/server/recipes/service";
import { ProductKindError } from "@/server/products/service";
import { parsePrintedOn } from "@/lib/printing/printed-on";
import {
  deleteJob,
  editFinishedJob,
  finishAll,
  finishJob,
  logCopies,
  MAX_COPIES,
  PrintError,
  startJob,
  startJobFromFile,
  type FinishFormInput,
} from "./service";

function refresh() {
  for (const p of ["/", "/print", "/prints", "/stock", "/machines", "/recipes", "/products", "/orders"])
    revalidatePath(p);
}

/** Filament per part (Dec 4), sent as one JSON field by the Start screen's filament list. */
const partsField = z.preprocess(
  (v) => {
    if (typeof v !== "string" || !v.trim()) return null;
    try {
      return JSON.parse(v);
    } catch {
      return "unreadable";
    }
  },
  z
    .array(
      z.object({
        filamentId: z.number({ error: "Choose the filament for every part" }).int().positive(),
        grams: z.number({ error: "Enter the grams of every part" }).positive("Every part needs more than 0 g"),
      }),
      { error: "Choose the filaments again" },
    )
    .min(1, "Choose a filament")
    .max(32)
    .nullable(),
);

const startFields = z.object({
  machineId: f.id("a printer"),
  filamentId: f.optionalId(),
  secondFilamentId: f.optionalId(),
  firstFilamentGrams: f.optionalNumber("the first filament's grams", { positive: true }),
  parts: partsField,
  plates: f
    .optionalNumber("how many plates", { min: 1 })
    .refine((n) => n == null || (Number.isInteger(n) && n <= MAX_COPIES + 1), {
      message: `Plates must be a whole number from 1 to ${MAX_COPIES + 1}`,
    }),
  againOf: f.optionalId(),
  // "Printed on" (Joe, Dec 30): Lebanon time from a datetime-local field; empty = now.
  printedOn: z
    .preprocess((v) => (typeof v === "string" && v.trim() ? v : undefined), z.string().optional())
    .transform((v, ctx) => {
      if (v == null) return null;
      const at = parsePrintedOn(v);
      if (!at) ctx.addIssue({ code: "custom", message: "Enter the date and time it printed" });
      return at;
    }),
});

/** One filament picked, or a filament list; the first part's filament stands for the job. */
const withFilament = <T extends z.infer<typeof startFields>>(s: z.ZodType<T>) =>
  s
    .refine((v) => v.filamentId != null || !!v.parts?.length, { message: "Choose a filament", path: ["filamentId"] })
    .transform((v) => ({ ...v, filamentId: v.filamentId ?? v.parts![0]!.filamentId }));

const startSchema = withFilament(startFields.extend({ recipeId: f.id("a recipe") }));
const startFromFileSchema = withFilament(startFields);

/**
 * Start print. With a `recipeImport` field (JSON, sent after the browser uploaded a .gcode),
 * the file is saved as a recipe and the print started together (Nov 26).
 */
export async function startPrintAction(_prev: FormState, fd: FormData): Promise<FormState> {
  const user = await requireUser();
  const { recipeImport, ...values } = formValues(fd);
  // Product or part per item of a saved recipe (Dec 15): "kind-<productId>" radios.
  const kinds: Record<number, "product" | "part"> = {};
  for (const [k, v] of Object.entries(values))
    if (k.startsWith("kind-") && (v === "product" || v === "part")) kinds[Number(k.slice(5))] = v;
  // Colour of the pieces (Dec 28): sent by the form; "" = no colour.
  const colour = "colour" in values ? values.colour!.slice(0, 60) : undefined;
  try {
    if (recipeImport) {
      const v = validate(startFromFileSchema, values);
      if (!v.ok) return v.state;
      let json: unknown;
      try {
        json = JSON.parse(recipeImport);
      } catch {
        return failure(values, "Choose the file again.");
      }
      const recipe = importSchema.safeParse(json);
      if (!recipe.success) {
        // Recipe fields are keyed "recipe.<path>" so the import details can show each one.
        const p = importProblems(recipe.error);
        const fieldErrors = Object.fromEntries(Object.entries(p.fieldErrors).map(([k, m]) => [`recipe.${k}`, m]));
        return { ...failure(values, p.error), fieldErrors };
      }
      await startJobFromFile(db(), { recipe: recipe.data, start: { ...v.data, colour, userId: user.id } });
    } else {
      const v = validate(startSchema, values);
      if (!v.ok) return v.state;
      await startJob(db(), { ...v.data, kinds, colour, userId: user.id });
    }
  } catch (e) {
    if (e instanceof PrintError && e.field)
      return { fieldErrors: { [e.field]: e.message }, values, version: Date.now() };
    const state = failure(
      values,
      e instanceof PrintError || e instanceof ImportError || e instanceof ProductKindError
        ? e.message
        : "Couldn't start. Nothing was saved. Try again.",
    );
    if (e instanceof ImportError && e.field?.startsWith("items."))
      return { ...state, fieldErrors: { [`recipe.${e.field}`]: e.message } };
    return state;
  }
  refresh();
  redirect("/");
}

const finishSchema = z.object({
  hours: f.number("the print time", { positive: true }),
  hoursSource: z.enum(["gcode_estimate", "confirmed", "entered"]),
  stoppedAtPct: f.number("how far it got", { min: 1, max: 100 }),
  powerCut: z.preprocess((v) => v === "on" || v === "true", z.boolean()),
  failureReason: f.optionalText(500),
});

/** A refused Finish or Edit: the message on its field when it names one, else on the form. */
function printFailure(values: Record<string, string>, e: unknown, fallback: string): FormState {
  if (!(e instanceof PrintError)) return failure(values, fallback);
  if (e.field) return { fieldErrors: { [e.field]: e.message }, values, version: Date.now() };
  return failure(values, e.message);
}

/** Good pieces (good-<itemId>) and weighed grams (weighed-<lineId>) are dynamic per plate. */
function parseFinish(
  values: Record<string, string>,
): { ok: true; data: FinishFormInput } | { ok: false; state: FormState } {
  const v = validate(finishSchema, values);
  const fieldErrors: Record<string, string> = v.ok ? {} : { ...v.state.fieldErrors };
  const good: Record<number, number> = {};
  const weighed: Record<number, number | null> = {};
  const products: Record<number, number> = {};
  const filaments: Record<number, number> = {};
  const colours: Record<number, string | null> = {};
  for (const [k, raw] of Object.entries(values)) {
    // Colour per plate line (Dec 28): "colour-<lineId>", "" = no colour.
    if (k.startsWith("colour-")) colours[Number(k.slice(7))] = raw.trim().slice(0, 60) || null;
    const text = raw.replace(/,/g, "").trim();
    if (k.startsWith("good-")) {
      const n = Number(text);
      if (text === "" || !Number.isInteger(n) || n < 0) fieldErrors[k] = "Enter a whole number, 0 or more";
      else good[Number(k.slice(5))] = n;
    }
    if (k.startsWith("product-")) {
      const n = Number(text);
      if (!Number.isInteger(n) || n <= 0) fieldErrors[k] = "Choose a product";
      else products[Number(k.slice(8))] = n;
    }
    if (k.startsWith("filament-")) {
      const n = Number(text);
      if (!Number.isInteger(n) || n <= 0) fieldErrors[k] = "Choose a filament";
      else filaments[Number(k.slice(9))] = n;
    }
    if (k.startsWith("weighed-")) {
      if (text === "") weighed[Number(k.slice(8))] = null;
      else if (!(Number(text) >= 0)) fieldErrors[k] = "Enter grams as a number";
      else weighed[Number(k.slice(8))] = Number(text);
    }
  }
  if (!v.ok || Object.keys(fieldErrors).length)
    return { ok: false, state: { fieldErrors, values, version: Date.now() } };
  return { ok: true, data: { ...v.data, good, weighed, products, colours, filaments } };
}

export async function finishPrintAction(id: number, _prev: FormState, fd: FormData): Promise<FormState> {
  await requireUser();
  const values = formValues(fd);
  const p = parseFinish(values);
  if (!p.ok) return p.state;
  try {
    // "All plates are printed" (Dec 15): the plates left from Start are logged with it.
    if (values.allPlates === "on") await finishAll(db(), id, p.data);
    else await finishJob(db(), id, p.data);
  } catch (e) {
    return printFailure(values, e, "Couldn't save. Nothing was recorded. Try again.");
  }
  refresh();
  redirect(`/print/${id}`);
}

export async function editPrintAction(id: number, _prev: FormState, fd: FormData): Promise<FormState> {
  const user = await requireUser();
  const values = formValues(fd);
  const p = parseFinish(values);
  if (!p.ok) return p.state;
  try {
    await editFinishedJob(db(), id, p.data, user.id);
  } catch (e) {
    return printFailure(values, e, "Couldn't save. Nothing was changed. Try again.");
  }
  refresh();
  redirect(`/print/${id}`);
}

/**
 * "Log again ×N" (Dec 15): N finished copies of a finished print, from the dialog's one field.
 * Owner only (Joe, Dec 30): copies move stock, and only the owner can see or undo them.
 */
export async function logAgainAction(id: number, _prev: FormState, fd: FormData): Promise<FormState> {
  await requireOwner();
  const values = formValues(fd);
  const text = (values.copies ?? "").trim();
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > MAX_COPIES)
    return { fieldErrors: { copies: `Enter a whole number from 1 to ${MAX_COPIES}` }, values, version: Date.now() };
  try {
    await logCopies(db(), id, n);
  } catch (e) {
    return failure(values, e instanceof PrintError ? e.message : "Couldn't save. Nothing was recorded. Try again.");
  }
  refresh();
  redirect(`/prints?logged=${n}`);
}

/**
 * Delete a print (restorable from Change history). Owner only (Joe, Dec 30): a delete reverses
 * stock and only the owner can restore it. Staff can still edit a finished print.
 */
export async function deletePrintAction(id: number) {
  const user = await requireOwner();
  try {
    await deleteJob(db(), id, user.id);
  } catch (e) {
    // Already deleted, e.g. from another tab (audit Dec 30): say so instead of an error page.
    if (!(e instanceof PrintError)) throw e;
    refresh();
    redirect("/prints?deleted=gone");
  }
  refresh();
  redirect("/prints?deleted=1");
}
