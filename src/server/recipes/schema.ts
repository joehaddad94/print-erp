import { z } from "zod";
import { f, NAME_MAX } from "@/server/form";

/** One plate item on import (D17): an existing product/part, or a new one named here. */
export const importItemSchema = z
  .object({
    productId: z.number().int().positive().nullable(),
    newProductName: z
      .string()
      .trim()
      .max(NAME_MAX, `Keep the product name to ${NAME_MAX} characters or fewer`)
      .nullable(),
    newProductKind: z.enum(["product", "part"]).default("product"),
    /** Product or part (Dec 15): for a new item its type; for an existing one, changes the item itself. */
    kind: z.enum(["product", "part"]).optional(),
    objectName: z.string().max(300).nullable(),
    qty: z.number({ error: "Enter how many are on the plate" }).int("Pieces must be a whole number").positive(),
    gramsPerPiece: z.number({ error: "Enter grams per piece" }).positive("Grams per piece must be more than 0"),
  })
  .refine((i) => i.productId != null || !!i.newProductName, {
    message: "Choose a product or name a new one",
    path: ["productId"],
  });

/** One part of the plate on one filament (Dec 4), as typed on the recipe or at Start print. */
export const splitLineSchema = z.object({
  grams: z.number({ error: "Enter the grams" }).positive("Grams must be more than 0"),
  filamentId: z.number().int().positive().nullable(),
  fromZ: z.number().nonnegative().nullable().optional(),
});

/** Filament per part: one line at least, at most 32 colour changes. */
export const splitSchema = z.array(splitLineSchema).min(1, "Add at least one filament").max(32);

/** Sent by the import screen as one JSON field after the file is uploaded. */
export const importSchema = z.object({
  fileUrl: z.string().min(1).max(2000),
  fileName: z.string().trim().min(1).max(255),
  name: z
    .string()
    .trim()
    .min(1, "Enter a recipe name")
    .max(NAME_MAX, `Keep the recipe name to ${NAME_MAX} characters or fewer`),
  recipeGroup: z.uuid().nullable(),
  changeNote: z
    .string()
    .trim()
    .max(500)
    .nullable()
    .transform((v) => v || null),
  items: z.array(importItemSchema).min(1, "Add at least one item"),
  /** Filament per part, when chosen at Start print from a file (Dec 4). Grams are the file's. */
  filamentSplit: splitSchema.nullable().optional(),
  /** Joe's values for what the file didn't state. Ignored for values the file does state. */
  confirmed: z
    .object({
      totalGrams: z.number().positive("Enter the grams per plate").nullable(),
      estimatedSeconds: z.number().positive("Enter the print time").nullable(),
    })
    .optional(),
});

export type ImportInput = z.infer<typeof importSchema>;

/**
 * Where an import problem goes on screen: keyed by the payload path ("name", "items.0.qty"), so
 * the import details show it next to that field. `error` is the one line above the form.
 */
export function importProblems(error: z.ZodError): { error: string; fieldErrors: Record<string, string> } {
  const fieldErrors: Record<string, string> = {};
  for (const issue of error.issues) fieldErrors[issue.path.join(".") || "form"] ??= issue.message;
  const shown = Object.keys(fieldErrors).some((k) => IMPORT_FIELDS.test(k));
  return {
    error: shown ? "Check the highlighted fields." : (error.issues[0]?.message ?? "Check the recipe details."),
    fieldErrors,
  };
}

/** Payload paths that have a field on the import screen. */
export const IMPORT_FIELDS =
  /^(name|changeNote|confirmed\.(totalGrams|estimatedSeconds)|items\.\d+\.(newProductName|qty|gramsPerPiece|productId|kind))$/;

/** D15 overrides: blank = use the file's value / the setting. */
export const overridesSchema = z.object({
  gramsOverride: f.optionalNumber("the grams per plate", { positive: true }),
  wasteAllowancePctOverride: f
    .optionalNumber("the waste allowance", { min: 0 })
    .refine((v) => v == null || v < 100, "The waste allowance must be below 100"),
  labourMinutes: f.optionalNumber("the hands-on minutes", { min: 0 }),
  stepsAndTips: f.optionalText(4000),
});

export type OverridesInput = z.infer<typeof overridesSchema>;
