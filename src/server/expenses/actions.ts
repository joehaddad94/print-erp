"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "@/db";
import { requireUser } from "@/server/auth/session";
import { failure, formValues, validate, type FormState } from "@/server/form";
import { getPurchase } from "@/server/purchases/service";
import { expenseSchema, isPurchase } from "./schema";
import { createExpense, deleteExpense, getExpense, updateExpense } from "./service";

function refresh() {
  for (const p of ["/expenses", "/purchases", "/suppliers", "/machines", "/stock"]) revalidatePath(p);
}

export async function createExpenseAction(_prev: FormState, fd: FormData): Promise<FormState> {
  await requireUser();
  const values = formValues(fd);
  const v = validate(expenseSchema, values);
  if (!v.ok) return v.state;
  try {
    await createExpense(db(), v.data);
  } catch {
    return failure(values, "Couldn't save. Nothing was recorded. Check your connection and try again.");
  }
  refresh();
  redirect(v.data.category === "machine" ? "/machines" : isPurchase(v.data.category) ? "/purchases" : "/expenses");
}

export async function updateExpenseAction(id: number, _prev: FormState, fd: FormData): Promise<FormState> {
  const user = await requireUser();
  const values = formValues(fd);
  const v = validate(expenseSchema, values);
  if (!v.ok) return v.state;
  const before = await getExpense(db(), id);
  try {
    await updateExpense(db(), id, v.data, user.id);
  } catch {
    return failure(values, "Couldn't save. Nothing was changed. Check your connection and try again.");
  }
  refresh();
  redirect(
    before?.purchaseId ? `/purchases/${before.purchaseId}` : isPurchase(v.data.category) ? "/purchases" : "/expenses",
  );
}

export async function deleteExpenseAction(id: number) {
  const user = await requireUser();
  const before = await getExpense(db(), id);
  const category = await deleteExpense(db(), id, user.id);
  refresh();
  // Back to the invoice while it still has lines; the list once the last one is gone.
  if (before?.purchaseId) {
    const left = await getPurchase(db(), before.purchaseId);
    redirect(left ? `/purchases/${before.purchaseId}` : "/purchases");
  }
  redirect(category && isPurchase(category) ? "/purchases" : "/expenses");
}
