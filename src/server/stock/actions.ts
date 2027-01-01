"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { stockItems } from "@/db/schema";
import { requireOwner, requireUser } from "@/server/auth/session";
import { f, failure, formValues, validate, type FormState } from "@/server/form";
import { ADJUST_REASONS, AdjustError, adjustStock, moveColour } from "./adjust";
import { createStockItem, deleteStockItem, StockItemError, updateStockItem } from "./items";

const schema = z.object({
  stockItemId: f.id("a stock item"),
  mode: z.enum(["weigh", "count", "delta"]),
  scaleG: f.optionalNumber("the scale reading", { min: 0 }),
  emptySpoolG: f.optionalNumber("the empty spool weight", { min: 0 }),
  spools: f.optionalNumber("the number of spools", { positive: true }),
  price: f.optionalNumber("the price paid", { min: 0 }),
  count: f.optionalNumber("what you have now", { min: 0 }),
  delta: f.optionalNumber("the change"),
  reason: z.enum(ADJUST_REASONS),
  note: f.optionalText(200),
});

/** R6 Adjust stock: owner only. */
export async function adjustStockAction(_p: FormState, fd: FormData): Promise<FormState> {
  const me = await requireOwner();
  const values = formValues(fd);
  const v = validate(schema, values);
  if (!v.ok) return v.state;
  try {
    const { price, ...rest } = v.data;
    const [it] = await db()
      .select({ unit: stockItems.unit })
      .from(stockItems)
      .where(eq(stockItems.id, rest.stockItemId));
    // Price is typed per kg for filament, per piece otherwise.
    const unitCostUsd = price == null ? null : it?.unit === "grams" ? price / 1000 : price;
    const r = await adjustStock(db(), { ...rest, unitCostUsd }, me.id);
    const u = r.unit === "grams" ? " g" : "";
    const n = (x: number) => Number(x.toFixed(1)).toLocaleString("en-US");
    for (const p of ["/", "/stock", "/history", "/print", "/orders"]) revalidatePath(p);
    redirect(
      `/stock?adjusted=${encodeURIComponent(`${r.item} set to ${n(r.measured)}${u} (${r.difference > 0 ? "+" : "−"}${n(Math.abs(r.difference))}${u}, ${v.data.reason.toLowerCase()})`)}`,
    );
  } catch (e) {
    if (e instanceof AdjustError) return failure(values, e.message);
    throw e;
  }
}

const newItemSchema = z
  .object({
    type: z.enum(["filament", "packaging", "machine_part", "other"]),
    material: f.optionalText(40),
    color: f.optionalText(60),
    name: f.optionalText(80),
    reorderLevel: f.optionalNumber("the warning level", { min: 0 }),
    quantity: f.optionalNumber("the quantity", { positive: true }),
    price: f.optionalNumber("the price paid", { min: 0 }),
  })
  .superRefine((v, ctx) => {
    const need = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    if (v.type === "filament") {
      if (!v.material) need("material", "Pick the material");
      if (!v.color) need("color", "Enter the colour");
    } else if (!v.name) need("name", "Enter a name");
    if (v.quantity != null && v.price == null) need("price", "Enter the price paid, so prints using it have a cost");
  });

/** New stock item, with an optional opening count. Opens Stock with a note of what was added. */
export async function createStockItemAction(_p: FormState, fd: FormData): Promise<FormState> {
  await requireUser();
  const values = formValues(fd);
  const v = validate(newItemSchema, values);
  if (!v.ok) return v.state;
  let name: string;
  try {
    ({ name } = await createStockItem(db(), v.data));
  } catch (e) {
    return failure(values, e instanceof StockItemError ? e.message : "Couldn't save. Nothing was added. Try again.");
  }
  revalidatePath("/stock");
  redirect(`/stock?adjusted=${encodeURIComponent(`${name} added to stock`)}`);
}

const editItemSchema = z.object({
  material: f.optionalText(40),
  color: f.optionalText(60),
  name: f.optionalText(80),
  reorderLevel: f.optionalNumber("the warning level", { min: 0 }),
  emptySpoolWeightG: f.optionalNumber("the empty spool weight", { min: 0 }),
  kind: z.enum(["consumable", "other"]).optional(),
});

/** Edit a filament or packaging/other stock item (Dec 28). Logged; Change history can restore it. */
export async function saveStockItemAction(
  id: number,
  filament: boolean,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const me = await requireUser();
  const values = formValues(fd);
  const v = validate(
    editItemSchema.superRefine((d, ctx) => {
      const need = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
      if (filament) {
        if (!d.material) need("material", "Enter the material");
        if (!d.color) need("color", "Enter the colour");
      } else if (!d.name) need("name", "Enter a name");
    }),
    values,
  );
  if (!v.ok) return v.state;
  let name: string;
  try {
    ({ name } = await updateStockItem(db(), id, v.data, me.id));
  } catch (e) {
    return failure(values, e instanceof StockItemError ? e.message : "Couldn't save. Nothing was changed. Try again.");
  }
  for (const p of ["/", "/stock", "/history", "/print", "/purchases", "/products", "/calculator"]) revalidatePath(p);
  redirect(`/stock?adjusted=${encodeURIComponent(`${name} saved`)}`);
}

const moveColourSchema = z.object({
  from: z.string().max(60).default(""),
  qty: f.number("how many", { positive: true }).refine(Number.isInteger, "Enter a whole number"),
  to: f.optionalText(60),
});

/** Product page "Change colour" (Dec 28, owner only): N pieces leave one colour for another. */
export async function moveColourAction(productId: number, _p: FormState, fd: FormData): Promise<FormState> {
  const me = await requireOwner();
  const values = formValues(fd);
  const v = validate(moveColourSchema, values);
  if (!v.ok) return v.state;
  try {
    const r = await moveColour(db(), { productId, from: v.data.from || null, to: v.data.to, qty: v.data.qty }, me.id);
    for (const p of ["/", "/stock", "/history", "/orders", `/products/${productId}`]) revalidatePath(p);
    return {
      ok: true,
      message: `${r.qty} moved from ${r.from ?? "no colour"} to ${r.to ?? "no colour"}.`,
      version: Date.now(),
    };
  } catch (e) {
    if (e instanceof AdjustError) return failure(values, e.message);
    throw e;
  }
}

/** Delete a stock item (Joe, Dec 30): owner only, enforced here. Refused while it has stock or is in use. */
export async function deleteStockItemAction(id: number) {
  const me = await requireOwner();
  let name: string;
  try {
    ({ name } = await deleteStockItem(db(), id, me.id));
  } catch (e) {
    const msg = e instanceof StockItemError ? e.message : "Couldn't delete. Nothing was changed. Try again.";
    redirect(`/stock/${id}?error=${encodeURIComponent(msg)}`);
  }
  for (const p of ["/", "/stock", "/history", "/print", "/purchases", "/products"]) revalidatePath(p);
  redirect(`/stock?adjusted=${encodeURIComponent(`${name} deleted. Change history can restore it.`)}`);
}
