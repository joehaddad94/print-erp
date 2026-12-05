"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "@/db";
import { requireUser } from "@/server/auth/session";
import { failure, formValues, validate, type FormState } from "@/server/form";
import { saveInlineField, type InlineResult } from "@/server/inline";
import { numberSetting } from "@/server/settings/service";
import { purchaseEditSchema, validatePurchase } from "./schema";
import { addPurchaseLines, createPurchase, deletePurchase, getPurchase, updatePurchase } from "./service";

function refresh() {
  for (const p of ["/purchases", "/suppliers", "/stock", "/machines"]) revalidatePath(p, "layout");
}

/** Add purchase: the invoice and all its lines. */
export async function createPurchaseAction(_prev: FormState, fd: FormData): Promise<FormState> {
  await requireUser();
  const values = formValues(fd);
  const v = validatePurchase(values);
  if (!v.ok) return v.state;
  let id: number;
  try {
    id = await createPurchase(db(), v.header, v.lines);
  } catch {
    return failure(values, "Couldn't save. Nothing was recorded. Check your connection and try again.");
  }
  refresh();
  redirect(`/purchases/${id}`);
}

/** Add items to an invoice already saved. */
export async function addPurchaseLinesAction(id: number, _prev: FormState, fd: FormData): Promise<FormState> {
  await requireUser();
  const values = formValues(fd);
  const v = validatePurchase(values);
  if (!v.ok) return v.state;
  try {
    await addPurchaseLines(db(), id, v.lines);
  } catch {
    return failure(values, "Couldn't save. Nothing was recorded. Check your connection and try again.");
  }
  refresh();
  redirect(`/purchases/${id}`);
}

/** Edit the invoice's date, supplier, payment, currency, reference or notes. */
export async function updatePurchaseAction(id: number, _prev: FormState, fd: FormData): Promise<FormState> {
  const user = await requireUser();
  const values = formValues(fd);
  const v = validate(purchaseEditSchema, values);
  if (!v.ok) return v.state;
  try {
    await updatePurchase(db(), id, v.data, user.id);
  } catch {
    return failure(values, "Couldn't save. Nothing was changed. Check your connection and try again.");
  }
  refresh();
  redirect(`/purchases/${id}`);
}

export async function deletePurchaseAction(id: number) {
  const user = await requireUser();
  await deletePurchase(db(), id, user.id);
  refresh();
  redirect("/purchases");
}

/**
 * Click-to-edit on the invoice page (D13, logged). Its lines follow. Switching to LBP takes the
 * rate from Settings; the rate can then be edited on its own.
 */
export async function updatePurchaseFieldAction(id: number, field: string, raw: string): Promise<InlineResult> {
  const user = await requireUser();
  const p = await getPurchase(db(), id);
  if (!p) return { ok: false, error: "This purchase was deleted." };
  const current: Record<string, unknown> = {
    spentOn: p.spentOn,
    supplierId: p.supplierId,
    paymentMethod: p.paymentMethod,
    currency: p.currency,
    lbpRate: p.currency === "LBP" ? String(Math.round(1 / p.rateToUsd)) : "",
    reference: p.reference,
    notes: p.notes,
  };
  if (field === "currency" && raw === "LBP" && p.currency !== "LBP") {
    const rate = await numberSetting(db(), "usd_lbp_rate");
    if (rate == null) return { ok: false, error: "Set the LBP per USD rate in Settings first." };
    current.lbpRate = String(rate);
  }
  if (field === "currency" && raw === "USD") current.lbpRate = "";
  const res = await saveInlineField(purchaseEditSchema, current, field, raw, (data) =>
    updatePurchase(db(), id, data, user.id),
  );
  if (res.ok) refresh();
  return res;
}
