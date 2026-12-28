import { and, asc, desc, eq, gt, isNull, notInArray, sql } from "drizzle-orm";
import { orderItems, orders } from "@/db/schema";
import { updateLogged, type Tx } from "@/server/edits/engine";
import { colourBuckets, freeFor, lockProduct, productTotals } from "@/server/stock/colours";

/**
 * R4 auto-reserve: hand the free pieces of one product to open confirmed orders, the order due
 * soonest first (no due date last, then oldest order). Runs when pieces come in (a print finishes,
 * an assembly) or are freed (a line shrinks, an order is cancelled or goes back to quoted).
 * A line for one colour only takes pieces of that colour (Dec 28). Returns how many were reserved.
 */
export async function allocate(tx: Tx, productId: number, userId?: number): Promise<number> {
  await lockProduct(tx, productId);
  const lines = await tx
    .select({
      id: orderItems.id,
      quantity: orderItems.quantity,
      qtyReserved: orderItems.qtyReserved,
      color: orderItems.color,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(
      and(
        eq(orderItems.productId, productId),
        isNull(orderItems.deletedAt),
        isNull(orders.deletedAt),
        eq(orders.status, "confirmed"),
        gt(orderItems.quantity, orderItems.qtyReserved),
      ),
    )
    .orderBy(sql`${orders.dueOn} asc nulls last`, asc(orders.id), asc(orderItems.id));
  let given = 0;
  for (const l of lines) {
    const free = await freeFor(tx, productId, l.color);
    if (free <= 0) continue;
    const take = Math.min(free, l.quantity - l.qtyReserved);
    await updateLogged(tx, orderItems, l.id, { qtyReserved: l.qtyReserved + take }, { userId, reason: "reserve" });
    given += take;
  }
  return given;
}

/**
 * After stock of a product went down (an edit, a delete): if more pieces are reserved than are on
 * hand, take reservations back from the orders due last, so those orders show "need to print" again.
 * Per colour first (lines that asked for it), then for the product as a whole (Dec 28).
 */
export async function fitColourReservations(tx: Tx, productId: number, userId?: number) {
  await lockProduct(tx, productId);
  const lines = await tx
    .select({ id: orderItems.id, qtyReserved: orderItems.qtyReserved, color: orderItems.color })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(
      and(
        eq(orderItems.productId, productId),
        isNull(orderItems.deletedAt),
        isNull(orders.deletedAt),
        gt(orderItems.qtyReserved, 0),
        notInArray(orders.status, ["delivered", "cancelled"]),
      ),
    )
    .orderBy(sql`${orders.dueOn} desc nulls first`, desc(orders.id), desc(orderItems.id));
  const release = async (from: typeof lines, over: number) => {
    for (const l of from) {
      if (over <= 0) break;
      const back = Math.min(over, l.qtyReserved);
      if (back <= 0) continue;
      await updateLogged(tx, orderItems, l.id, { qtyReserved: l.qtyReserved - back }, { userId, reason: "release" });
      l.qtyReserved -= back;
      over -= back;
    }
  };
  const buckets = await colourBuckets(tx, productId);
  const colours = new Set(lines.filter((l) => l.color != null).map((l) => l.color!.toLowerCase()));
  for (const c of colours) {
    const mine = lines.filter((l) => l.color != null && l.color.toLowerCase() === c);
    const have = buckets.find((b) => b.colour != null && b.colour.toLowerCase() === c)?.onHand ?? 0;
    await release(mine, Math.ceil(mine.reduce((n, l) => n + l.qtyReserved, 0) - Math.max(0, have)));
  }
  const t = await productTotals(tx, productId);
  await release(lines, Math.ceil(Math.min(t.reserved, t.reserved - Math.max(0, t.onHand))));
}
