import { z } from "zod";
import { f, type FormState } from "@/server/form";
import { expenseSchema, type ExpenseInput } from "@/server/expenses/schema";

/** Fields of one invoice line in the Add purchase form, sent as `<field>.<n>` (`grams.0`, `amount.1`). */
export const LINE_FIELDS = [
  "category",
  "filamentId",
  "packagingId",
  "newMaterial",
  "newColor",
  "emptySpoolWeightG",
  "newPackagingName",
  "grams",
  "pieces",
  "brand",
  "amount",
] as const;

/** The invoice itself: one supplier, one date, one payment, one currency. */
export const purchaseHeaderSchema = z.object({
  reference: f.optionalText(60),
  notes: f.optionalText(),
});

export type PurchaseHeader = {
  spentOn: string;
  supplierId: number | null;
  currency: "USD" | "LBP";
  lbpRate: number | null;
  paymentMethod: ExpenseInput["paymentMethod"];
  reference: string | null;
  notes: string | null;
};

/** Which line numbers the form sent, from the hidden `lines` field ("0,1,3"). */
export const lineKeys = (values: Record<string, string>) =>
  (values.lines ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s));

/**
 * Checks a whole invoice: every line is checked as a purchase (the same rules as before, D9/D23),
 * with the invoice's date, supplier, currency and payment. An error on a line field is reported on
 * that line (`grams.1`); an error on the invoice fields once, under its own name.
 */
export function validatePurchase(
  values: Record<string, string>,
): { ok: true; header: PurchaseHeader; lines: ExpenseInput[] } | { ok: false; state: FormState } {
  const fieldErrors: Record<string, string> = {};
  const keys = lineKeys(values);
  const head = purchaseHeaderSchema.safeParse(values);
  if (!head.success) for (const i of head.error.issues) fieldErrors[String(i.path[0])] ??= i.message;
  if (!keys.length) fieldErrors.form = "Add at least one item";
  const lines: ExpenseInput[] = [];
  for (const k of keys) {
    const one: Record<string, string> = { ...values, notes: "" };
    for (const field of LINE_FIELDS) one[field] = values[`${field}.${k}`] ?? "";
    const parsed = expenseSchema.safeParse(one);
    if (parsed.success) {
      lines.push(parsed.data);
      continue;
    }
    for (const issue of parsed.error.issues) {
      const field = String(issue.path[0] ?? "form");
      const key = (LINE_FIELDS as readonly string[]).includes(field) ? `${field}.${k}` : field;
      fieldErrors[key] ??= issue.message;
    }
  }
  if (Object.keys(fieldErrors).length || !head.success)
    return {
      ok: false,
      state: {
        fieldErrors,
        values,
        version: Date.now(),
        error: fieldErrors.form,
      },
    };
  const first = lines[0]!;
  return {
    ok: true,
    lines,
    header: {
      spentOn: first.spentOn,
      supplierId: first.supplierId,
      currency: first.currency,
      lbpRate: first.lbpRate,
      paymentMethod: first.paymentMethod,
      reference: head.data.reference,
      notes: head.data.notes,
    },
  };
}

/** Edit an invoice's own fields: date, supplier, payment, currency, reference, notes. */
export const purchaseEditSchema = z
  .object({
    spentOn: f.date("the date"),
    currency: f.currency(),
    lbpRate: f.optionalNumber("the LBP rate", { positive: true }),
    supplierId: f.optionalId(),
    supplierSearch: f.optionalText(200),
    paymentMethod: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.enum(["cash", "whish", "omt", "bank_transfer", "card", "other"]).optional(),
    ),
    reference: f.optionalText(60),
    notes: f.optionalText(),
  })
  .superRefine((v, ctx) => {
    if (v.supplierSearch && v.supplierId == null)
      ctx.addIssue({
        code: "custom",
        path: ["supplierId"],
        message: `“${v.supplierSearch}” isn't a supplier yet. Pick one from the list, or use + New supplier.`,
      });
    if (v.currency === "LBP" && v.lbpRate == null)
      ctx.addIssue({ code: "custom", path: ["lbpRate"], message: "Enter today's LBP per USD rate" });
  });
export type PurchaseEdit = z.infer<typeof purchaseEditSchema>;
