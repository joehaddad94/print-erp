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
  return db.transaction((tx) => updateLogged(tx, products, id, i, { userId }));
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
  const onHand = Number(stock[0]?.onHand ?? 0);
  const avg = stock[0]?.avg == null ? null : Number(stock[0].avg);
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
