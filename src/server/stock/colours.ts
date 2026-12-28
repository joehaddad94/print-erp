import { and, asc, desc, eq, isNull, ne, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type * as schema from "@/db/schema";
import { orderItems, orders, productStock, products, stockAvailable, stockItems } from "@/db/schema";
import type { Tx } from "@/server/edits/engine";
import { cleanColour, colourStockName, sameColour } from "@/lib/colour";

export { ANY_COLOUR, NO_COLOUR, cleanColour, colourStockName, filamentColourName, sameColour } from "@/lib/colour";

type Db = PostgresJsDatabase<typeof schema>;

/**
 * Product colours (Joe, Dec 28): one product, one price and parts list, its stock counted per colour.
 * Each colour is its own stock item of the product; the item with no colour holds stock from before
 * colours ("No colour"). An order line asks for one colour or any; a print puts its pieces in one.
 */

function productLabel(p: { name: string; variant: string | null }) {
  return p.variant ? `${p.name} (${p.variant})` : p.name;
}

const colourMatch = (colour: string | null) =>
  sql`lower(coalesce(${stockItems.color}, '')) = ${(cleanColour(colour) ?? "").toLowerCase()}`;

/** Two reservations of one product never take the same pieces (all its colours share one lock). */
export async function lockProduct(tx: Tx, productId: number) {
  await tx.execute(sql`select pg_advisory_xact_lock(7, ${productId})`);
}

/**
 * The stock item of a product in one colour: the live one, else the one deleted with the product
 * (so an old print of a deleted product moves the stock Restore brings back), else a new one.
 */
export async function colourItem(
  tx: Db | Tx,
  productId: number,
  colour: string | null,
  opts: { create?: boolean } = { create: true },
): Promise<number | null> {
  const [s] = await tx
    .select({ id: stockItems.id })
    .from(stockItems)
    .where(and(eq(stockItems.productId, productId), colourMatch(colour)))
    .orderBy(sql`${stockItems.deletedAt} desc nulls first`, desc(stockItems.id))
    .limit(1);
  if (s || opts.create === false) return s?.id ?? null;
  const [p] = await tx.select().from(products).where(eq(products.id, productId));
  if (!p) return null;
  const c = cleanColour(colour);
  const [row] = await tx
    .insert(stockItems)
    .values({
      name: colourStockName(productLabel(p), c),
      type: p.kind === "part" ? "printed_part" : "finished_product",
      unit: "pieces",
      productId,
      color: c,
    })
    .returning({ id: stockItems.id });
  return row!.id;
}

export type ColourBucket = {
  stockItemId: number;
  colour: string | null;
  onHand: number;
  /** Reserved by open order lines that asked for this colour (no colour: the "any colour" lines). */
  reserved: number;
};

/** A product's live stock per colour, no colour first, then by name. */
export async function colourBuckets(db: Db | Tx, productId: number): Promise<ColourBucket[]> {
  const rows = await db
    .select({
      stockItemId: stockItems.id,
      colour: stockItems.color,
      onHand: sql<number>`coalesce(${stockAvailable.onHand}, 0)`.mapWith(Number),
      reserved: sql<number>`coalesce(${stockAvailable.reserved}, 0)`.mapWith(Number),
    })
    .from(stockItems)
    .leftJoin(stockAvailable, eq(stockAvailable.stockItemId, stockItems.id))
    .where(and(eq(stockItems.productId, productId), isNull(stockItems.deletedAt)))
    .orderBy(sql`${stockItems.color} is not null`, asc(sql`lower(${stockItems.color})`));
  return rows;
}

/** On hand and reserved for a product in every colour together. */
export async function productTotals(db: Db | Tx, productId: number) {
  const [t] = await db.select().from(productStock).where(eq(productStock.productId, productId));
  return { onHand: Number(t?.onHand ?? 0), reserved: Number(t?.reserved ?? 0) };
}

/**
 * Pieces an order line could still reserve. Any colour: what's free of the product. One colour:
 * what's free in that colour, and never more than what's free of the product overall (an "any"
 * line may be counting on those pieces). Both limits together keep every reservation fillable.
 */
export async function freeFor(db: Db | Tx, productId: number, colour: string | null): Promise<number> {
  const t = await productTotals(db, productId);
  const total = Math.floor(t.onHand - t.reserved);
  if (cleanColour(colour) == null) return Math.max(0, total);
  const b = (await colourBuckets(db, productId)).find((x) => x.colour != null && sameColour(x.colour, colour));
  const own = b ? Math.floor(b.onHand - b.reserved) : 0;
  return Math.max(0, Math.min(total, own));
}

/**
 * Where an "any colour" line's pieces come from at delivery: stock with no colour first, then the
 * colour with the most pieces nobody else asked for. Lines of this order are left out of "asked for".
 */
export async function pickAnyColour(
  tx: Tx,
  productId: number,
  qty: number,
  exceptOrderId: number,
): Promise<{ stockItemId: number; qty: number }[]> {
  const buckets = await colourBuckets(tx, productId);
  const asked = await tx
    .select({
      colour: sql<string>`lower(${orderItems.color})`,
      n: sql<number>`sum(${orderItems.qtyReserved})`.mapWith(Number),
    })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(
      and(
        eq(orderItems.productId, productId),
        isNull(orderItems.deletedAt),
        isNull(orders.deletedAt),
        ne(orders.id, exceptOrderId),
        sql`${orders.status} not in ('delivered','cancelled')`,
        sql`${orderItems.color} is not null`,
      ),
    )
    .groupBy(sql`lower(${orderItems.color})`);
  const free = buckets.map((b) => ({
    ...b,
    free: b.onHand - (b.colour == null ? 0 : (asked.find((a) => a.colour === b.colour!.toLowerCase())?.n ?? 0)),
  }));
  const order = [...free].sort((a, b) =>
    a.colour == null ? -1 : b.colour == null ? 1 : b.free - a.free || a.stockItemId - b.stockItemId,
  );
  const out: { stockItemId: number; qty: number }[] = [];
  let left = qty;
  for (const b of order) {
    if (left <= 0) break;
    const take = Math.min(left, Math.floor(b.free));
    if (take > 0) {
      out.push({ stockItemId: b.stockItemId, qty: take });
      left -= take;
    }
  }
  if (left > 0) {
    // Only when stock was counted down after reserving: take the rest where most pieces are.
    const most = [...free].sort((a, b) => b.onHand - a.onHand)[0];
    const id = most?.stockItemId ?? (await colourItem(tx, productId, null))!;
    const same = out.find((o) => o.stockItemId === id);
    if (same) same.qty += left;
    else out.push({ stockItemId: id, qty: left });
  }
  return out;
}

/** Colours a product has stock items in (for pickers), with on hand, no colour left out. */
export async function productColours(db: Db | Tx, productId: number) {
  return (await colourBuckets(db, productId)).filter((b) => b.colour != null);
}

/** Colours of the filaments in stock ("Black", "Marble"), for colour pickers. */
export async function filamentColourNames(db: Db | Tx): Promise<string[]> {
  const rows = await db
    .selectDistinct({ c: stockItems.color })
    .from(stockItems)
    .where(and(eq(stockItems.type, "filament"), isNull(stockItems.deletedAt), sql`${stockItems.color} is not null`));
  return rows.map((r) => r.c!).sort((a, b) => a.localeCompare(b));
}
