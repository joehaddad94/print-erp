"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "@/db";
import { requireUser } from "@/server/auth/session";
import { failure, formValues, validate, type FormState } from "@/server/form";
import { importProblems, importSchema, overridesSchema, splitSchema } from "./schema";
import { findBySha, ImportError, importRecipe, saveFilamentSplit, updateOverrides } from "./service";

export type ImportState = {
  error?: string;
  /** Keyed by payload path ("name", "items.0.qty"), shown next to the field. */
  fieldErrors?: Record<string, string>;
  duplicateOf?: { id: number; name: string; version: number };
  saved?: { id: number };
};

/** Step 2 of the import, after the browser uploaded the file (D14). */
export async function importRecipeAction(payload: unknown): Promise<ImportState> {
  const user = await requireUser();
  const parsed = importSchema.safeParse(payload);
  if (!parsed.success) return importProblems(parsed.error);
  try {
    const r = await importRecipe(db(), parsed.data, user.id);
    revalidatePath("/recipes");
    revalidatePath("/products");
    return { saved: { id: r.id } };
  } catch (e) {
    if (e instanceof ImportError)
      return {
        error: e.message,
        duplicateOf: e.duplicateOf,
        ...(e.field?.startsWith("items.") && e.field !== "items" ? { fieldErrors: { [e.field]: e.message } } : {}),
      };
    return { error: "Couldn't save. Nothing was recorded. Check your connection and try again." };
  }
}

/** R-06: checked in the browser before uploading, so the same file isn't uploaded twice. */
export async function findDuplicateAction(sha: string) {
  await requireUser();
  if (!/^[0-9a-f]{64}$/.test(sha)) return null;
  return findBySha(db(), sha);
}

export async function saveOverridesAction(id: number, _prev: FormState, fd: FormData): Promise<FormState> {
  const user = await requireUser();
  const values = formValues(fd);
  const v = validate(overridesSchema, values);
  if (!v.ok) return v.state;
  try {
    await updateOverrides(db(), id, v.data, user.id);
  } catch (e) {
    return failure(values, e instanceof ImportError ? e.message : "Couldn't save. Nothing was changed.");
  }
  revalidatePath(`/recipes/${id}`);
  redirect(`/recipes/${id}`);
}

/** Filament per part on the recipe (Dec 4): a JSON list from the editor; logged like any edit. */
export async function saveFilamentSplitAction(id: number, _prev: FormState, fd: FormData): Promise<FormState> {
  const user = await requireUser();
  const values = formValues(fd);
  let json: unknown;
  try {
    json = JSON.parse(values.split ?? "");
  } catch {
    return failure(values, "Couldn't read the filaments. Try again.");
  }
  const v = splitSchema.safeParse(json);
  if (!v.success) {
    const issue = v.error.issues[0];
    const message =
      issue?.path.at(-1) === "grams" ? "Every part needs more than 0 g." : (issue?.message ?? "Check the filaments.");
    return { fieldErrors: { split: message }, values, version: Date.now() };
  }
  try {
    await saveFilamentSplit(db(), id, v.data, { userId: user.id });
  } catch (e) {
    return failure(values, e instanceof ImportError ? e.message : "Couldn't save. Nothing was changed.");
  }
  revalidatePath(`/recipes/${id}`);
  revalidatePath("/print");
  redirect(`/recipes/${id}`);
}
