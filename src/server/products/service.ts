import { colourStockName } from "@/lib/colour";
import { and, asc, eq, isNotNull, isNull, ne, notInArray, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type * as schema from "@/db/schema";
import {
  customers,
  editLog,
  orderItems,
  orders,
  printJobItems,
  printJobs,
  productParts,
  products,
  recipeItems,
  recipes,
  stockAvailable,
  stockAverageCost,
  stockItems,
} from "@/db/schema";
import { lastEdited, softDeleteLogged, updateLogged, type Tx } from "@/server/edits/engine";
import { InlineRefusal } from "@/server/inline";
import type { ProductInput } from "./schema";

type Db = PostgresJsDatabase<typeof schema>;

export function productLabel(p: { name: string; variant: string | null }) {
  return p.variant ? `${p.name} (${p.variant})` : p.name;
}

export async function listProducts(db: Db) {
  const rows = await db
    .select({
      id: products.id,
      name: products.name,
      variant: products.variant,
      kind: products.kind,
      salePriceUsd: products.salePriceUsd,
      packagingName: stockItems.name,
      recipeCount: sql<number>`(select count(*)::int from recipe_items ri join recipes r on r.id = ri.recipe_id
        where ri.product_id = "products"."id" and ri.deleted_at is null and r.is_current and r.deleted_at is null)`,
    })
    .from(products)
    .leftJoin(stockItems, eq(stockItems.id, products.packagingItemId))
    .where(isNull(products.deletedAt))
    .orderBy(asc(products.kind), asc(products.name), asc(products.variant));
  const edited = await lastEdited(
    db,
    "products",
    rows.map((r) => r.id),
  );
  return rows.map((r) => ({ ...r, editedAt: edited.get(r.id) ?? null }));
}

export async function getProduct(db: Db, id: number) {
  const [p] = await db
    .select()
    .from(products)
    .where(and(eq(products.id, id), isNull(products.deletedAt)));
  return p ?? null;
}

export function packagingOptions(db: Db) {
  return db
    .select({ id: stockItems.id, name: stockItems.name })
    .from(stockItems)
    .where(and(eq(stockItems.type, "consumable"), isNull(stockItems.deletedAt)))
    .orderBy(asc(stockItems.name));
}

export async function createProduct(db: Db, i: ProductInput) {
  const [row] = await db.insert(products).values(i).returning({ id: products.id });
  return row!.id;
}

export async function updateProduct(db: Db, id: number, i: ProductInput, userId?: number) {
  return db.transaction(async (tx) => {
    const [before] = await tx.select({ kind: products.kind }).from(products).where(eq(products.id, id)).for("update");
    if (before && before.kind !== i.kind) {
      const why = await kindChangeBlockers(tx, id, i.kind);
      if (why.length) throw new ProductKindError(why[0]!);
    }
    const res = await updateLogged(tx, products, id, i, { userId });
    if (res.changed.includes("kind")) await syncStockType(tx, id, i.kind, userId);
    if (res.changed.includes("name") || res.changed.includes("variant")) await syncStockName(tx, id, userId);
    return res;
  });
}

type Kind = (typeof products.$inferSelect)["kind"];

/** Product ↔ part refused for a reason Joe can fix (shown on the product page and on Start print). */
export class ProductKindError extends InlineRefusal {}

/**
 * Product vs part is a property of the item (Dec 15), so changing it is checked against what
 * already relies on it: a part can't be on an open order or quote, and can't have its own parts
 * list; a product can't sit in another product's parts list.
 */
export async function kindChangeBlockers(db: Db | Tx, id: number, to: Kind): Promise<string[]> {
  const [p] = await db.select().from(products).where(eq(products.id, id));
  if (!p || p.kind === to) return [];
  const name = productLabel(p);
  if (to === "part") {
    const [open, parts] = await Promise.all([
      db
        .selectDistinct({ orderId: orders.id, status: orders.status })
        .from(orderItems)
        .innerJoin(orders, eq(orders.id, orderItems.orderId))
        .where(
          and(
            eq(orderItems.productId, id),
            isNull(orderItems.deletedAt),
            isNull(orders.deletedAt),
            notInArray(orders.status, ["delivered", "cancelled"]),
          ),
        )
        .orderBy(orders.id),
      db
        .select({ id: productParts.id })
        .from(productParts)
        .where(and(eq(productParts.productId, id), isNull(productParts.deletedAt))),
    ]);
    const out = open.map(
      (o) =>
        `${name} is on ${o.status === "quoted" ? "quote" : "order"} #${o.orderId}. A part can't be sold: deliver, cancel or remove that line first.`,
    );
    if (parts.length) out.push(`${name} has its own parts list. A part can't: empty that list first.`);
    return out;
  }
  const usedIn = await db
    .select({ name: products.name, variant: products.variant })
    .from(productParts)
    .innerJoin(products, eq(products.id, productParts.productId))
    .where(and(eq(productParts.partId, id), isNull(productParts.deletedAt), isNull(products.deletedAt)));
  return usedIn.map((u) => `${name} is in the parts list of ${productLabel(u)}. Take it off that list first.`);
}

/** Its finished stock moves to the matching Stock panel (Products or Parts). */
async function syncStockType(tx: Tx, productId: number, kind: Kind, userId?: number) {
  const live = await tx
    .select({ id: stockItems.id })
    .from(stockItems)
    .where(and(eq(stockItems.productId, productId), isNull(stockItems.deletedAt)));
  for (const s of live)
    await updateLogged(
      tx,
      stockItems,
      s.id,
      { type: kind === "part" ? "printed_part" : "finished_product" },
      { userId, reason: "Type of its product changed" },
    );
}

/** Its stock item carries the product's name (Stock, purchases, history), so a rename follows it there. */
export async function syncStockName(tx: Tx, productId: number, userId?: number) {
  const [p] = await tx.select().from(products).where(eq(products.id, productId));
  if (!p) return;
  const items = await tx
    .select({ id: stockItems.id, color: stockItems.color })
    .from(stockItems)
    .where(eq(stockItems.productId, productId));
  for (const s of items)
    await updateLogged(
      tx,
      stockItems,
      s.id,
      { name: colourStockName(productLabel(p), s.color) },
      { userId, reason: "Its product was renamed" },
    );
}

/**
 * Product or part, chosen on Start print or Import (Dec 15): changes the item itself, everywhere.
 * A part is never sold, so its price and packaging go with the same logged edit.
 */
export async function setProductKind(tx: Tx, id: number, kind: Kind, userId?: number | null) {
  const [p] = await tx.select().from(products).where(eq(products.id, id)).for("update");
  if (!p || p.kind === kind) return;
  const why = await kindChangeBlockers(tx, id, kind);
  if (why.length) throw new ProductKindError(why[0]!);
  await updateLogged(
    tx,
    products,
    id,
    kind === "part" ? { kind, salePriceUsd: null, packagingItemId: null } : { kind },
    { userId, reason: "Changed on the plate" },
  );
  await syncStockType(tx, id, kind, userId ?? undefined);
}

export class ProductDeleteError extends Error {}

/**
 * What deleting a product would touch (Dec 4, owner only). `blockers` are the reasons it can't go
 * yet: an open order or quote sells it, a print of it is running, or a live product is built from
 * it. Everything else stays in history: past prints, sales and costs keep pointing at it.
 */
export async function productDeleteCheck(db: Db | Tx, id: number) {
  const [open, running, usedIn, stock, recipeRows] = await Promise.all([
    db
      .selectDistinct({ orderId: orders.id, status: orders.status, customer: customers.name })
      .from(orderItems)
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .leftJoin(customers, eq(customers.id, orders.customerId))
      .where(
        and(
          eq(orderItems.productId, id),
          isNull(orderItems.deletedAt),
          isNull(orders.deletedAt),
          notInArray(orders.status, ["delivered", "cancelled"]),
        ),
      )
      .orderBy(orders.id),
    db
      .selectDistinct({ jobId: printJobs.id })
      .from(printJobItems)
      .innerJoin(printJobs, eq(printJobs.id, printJobItems.printJobId))
      .where(
        and(
          eq(printJobItems.productId, id),
          isNull(printJobItems.deletedAt),
          isNull(printJobs.deletedAt),
          isNull(printJobs.finishedAt),
        ),
      ),
    db
      .select({ id: products.id, name: products.name, variant: products.variant })
      .from(productParts)
      .innerJoin(products, eq(products.id, productParts.productId))
      .where(
        and(
          eq(productParts.partId, id),
          isNull(productParts.deletedAt),
          isNull(products.deletedAt),
          ne(products.id, id),
        ),
      ),
    db
      .select({ onHand: stockAvailable.onHand, avg: stockAverageCost.avgUnitCostUsd })
      .from(stockItems)
      .leftJoin(stockAvailable, eq(stockAvailable.stockItemId, stockItems.id))
      .leftJoin(stockAverageCost, eq(stockAverageCost.stockItemId, stockItems.id))
      .where(and(eq(stockItems.productId, id), isNull(stockItems.deletedAt))),
    db
      .selectDistinct({ id: recipes.id })
      .from(recipeItems)
      .innerJoin(recipes, eq(recipes.id, recipeItems.recipeId))
      .where(
        and(
          eq(recipeItems.productId, id),
          isNull(recipeItems.deletedAt),
          isNull(recipes.deletedAt),
          eq(recipes.isCurrent, true),
        ),
      ),
  ]);
  // Every colour of it together (Dec 28).
  const onHand = stock.reduce((n, x) => n + Number(x.onHand ?? 0), 0);
  const value = stock.reduce((n, x) => n + Math.max(0, Number(x.onHand ?? 0)) * Number(x.avg ?? 0), 0);
  const avg = stock.some((x) => x.avg != null) && onHand > 0 ? value / onHand : null;
  const blockers: string[] = [];
  for (const o of open)
    blockers.push(
      `${o.status === "quoted" ? "Quote" : "Order"} #${o.orderId}${o.customer ? ` for ${o.customer}` : ""} has it. Deliver, cancel or remove the line first.`,
    );
  for (const j of running) blockers.push(`Print #${j.jobId} of it is running. Finish or delete that print first.`);
  for (const p of usedIn) blockers.push(`${productLabel(p)} is built from it. Take it off that parts list first.`);
  return {
    blockers,
    openOrders: open.map((o) => o.orderId),
    runningJobs: running.map((j) => j.jobId),
    usedIn: usedIn.map((p) => ({ id: p.id, name: productLabel(p) })),
    onHand,
    stockValueUsd: avg != null && onHand > 0 ? onHand * avg : null,
    recipeCount: recipeRows.length,
  };
}

export type ProductDeleteCheck = Awaited<ReturnType<typeof productDeleteCheck>>;

/**
 * Soft delete (D13): the product and its stock item get the same deleted_at, both logged, so Change
 * history → Restore brings back both, with every stock movement untouched. Refused while
 * productDeleteCheck has blockers, re-checked inside the transaction.
 */
export async function deleteProduct(db: Db, id: number, userId: number) {
  return db.transaction(async (tx) => {
    const [p] = await tx
      .select({ id: products.id })
      .from(products)
      .where(and(eq(products.id, id), isNull(products.deletedAt)))
      .for("update");
    if (!p) throw new ProductDeleteError("This product was already deleted.");
    const check = await productDeleteCheck(tx, id);
    if (check.blockers.length) throw new ProductDeleteError(check.blockers[0]!);
    const at = new Date();
    await softDeleteLogged(tx, products, id, { userId, at });
    const live = await tx
      .select({ id: stockItems.id })
      .from(stockItems)
      .where(and(eq(stockItems.productId, id), isNull(stockItems.deletedAt)));
    for (const s of live)
      await softDeleteLogged(tx, stockItems, s.id, { userId, at, reason: "Deleted with its product" });
  });
}

/** Restore (Change history) of a product also brings back the stock item deleted with it. */
export async function restoreProductStock(tx: Tx, productId: number, deletedAt: Date, userId: number, reason: string) {
  const [live] = await tx
    .select({ id: stockItems.id })
    .from(stockItems)
    .where(and(eq(stockItems.productId, productId), isNull(stockItems.deletedAt)));
  if (live) return;
  const rows = await tx
    .select({ id: stockItems.id })
    .from(stockItems)
    .where(
      and(eq(stockItems.productId, productId), isNotNull(stockItems.deletedAt), eq(stockItems.deletedAt, deletedAt)),
    );
  for (const s of rows) {
    await tx.update(stockItems).set({ deletedAt: null, updatedAt: new Date() }).where(eq(stockItems.id, s.id));
    await tx.insert(editLog).values({
      tableName: "stock_items",
      rowId: s.id,
      field: "deleted_at",
      oldValue: deletedAt.toISOString() as never,
      newValue: null,
      reason,
      action: "edit",
      editedBy: userId,
    });
  }
}
