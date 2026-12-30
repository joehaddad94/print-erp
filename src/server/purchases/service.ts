import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type * as schema from "@/db/schema";
import { expenses, purchases, suppliers } from "@/db/schema";
import { rateToUsdFromLbpRate } from "@/lib/money";
import { updateLogged, type Tx } from "@/server/edits/engine";
import type { ExpenseInput } from "@/server/expenses/schema";
import { createExpense, deleteExpense, getExpense, listExpenses, updateExpense } from "@/server/expenses/service";
import type { PurchaseEdit, PurchaseHeader } from "./schema";

type Db = PostgresJsDatabase<typeof schema> | Tx;
type Line = Awaited<ReturnType<typeof listExpenses>>[number];

const rateOf = (h: { currency: "USD" | "LBP"; lbpRate: number | null }) =>
  h.currency === "USD" ? 1 : rateToUsdFromLbpRate(h.lbpRate!);

/** Add purchase: the invoice and every line (each adds its stock, D9) in one transaction. */
export async function createPurchase(db: Db, header: PurchaseHeader, lines: ExpenseInput[]) {
  return db.transaction(async (tx) => {
    const [p] = await tx
      .insert(purchases)
      .values({
        spentOn: header.spentOn,
        supplierId: header.supplierId,
        currency: header.currency,
        rateToUsd: rateOf(header),
        paymentMethod: header.paymentMethod ?? null,
        reference: header.reference,
        notes: header.notes,
      })
      .returning({ id: purchases.id });
    for (const line of lines) await createExpense(tx, line, { purchaseId: p!.id });
    return p!.id;
  });
}

/** More lines on an invoice you already saved: they take the invoice's date, supplier and currency. */
export async function addPurchaseLines(db: Db, id: number, lines: ExpenseInput[]) {
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(purchases).where(eq(purchases.id, id));
    if (!p) throw new Error("Purchase not found");
    for (const line of lines)
      await createExpense(
        tx,
        {
          ...line,
          spentOn: p.spentOn,
          supplierId: p.supplierId,
          currency: p.currency,
          lbpRate: p.currency === "LBP" ? 1 / p.rateToUsd : null,
          paymentMethod: (p.paymentMethod ?? undefined) as ExpenseInput["paymentMethod"],
        },
        { purchaseId: id },
      );
  });
}

/**
 * Edit the invoice's own fields (logged, D13). Each line follows (also logged), so its stock
 * movement date and price per unit follow a new date, currency or rate.
 */
export async function updatePurchase(db: Db, id: number, e: PurchaseEdit, userId?: number) {
  return db.transaction(async (tx) => {
    await updateLogged(
      tx,
      purchases,
      id,
      {
        spentOn: e.spentOn,
        supplierId: e.supplierId,
        currency: e.currency,
        rateToUsd: rateOf(e),
        paymentMethod: e.paymentMethod ?? null,
        reference: e.reference,
        notes: e.notes,
      },
      { userId },
    );
    const lines = await tx
      .select({ id: expenses.id })
      .from(expenses)
      .where(and(eq(expenses.purchaseId, id), isNull(expenses.deletedAt)));
    for (const { id: lineId } of lines) {
      const l = (await getExpense(tx, lineId))!;
      const qty = l.purchaseQty == null ? null : l.purchaseQty;
      await updateExpense(
        tx,
        lineId,
        {
          spentOn: e.spentOn,
          category: l.category,
          amount: l.amount,
          currency: e.currency,
          lbpRate: e.lbpRate,
          supplierId: e.supplierId,
          paymentMethod: e.paymentMethod,
          description: l.description,
          paidTo: l.paidTo,
          repeatsMonthly: l.repeatsMonthly,
          supplierSearch: null,
          notes: l.notes,
          brand: l.brand,
          filamentId: null,
          newMaterial: null,
          newColor: null,
          grams: l.category === "filament" ? qty : null,
          emptySpoolWeightG: null,
          packagingId: null,
          newPackagingName: null,
          pieces:
            l.category === "packaging" || l.category === "machine_part" || l.category === "other_stock" ? qty : null,
          machineName: null,
          machineModel: null,
          machineNozzleMm: null,
          machineBedXMm: null,
          machineBedYMm: null,
          machineLifeHours: null,
          machinePowerKw: null,
        },
        userId,
      );
    }
  });
}

/** Delete the whole invoice: every line goes (soft, logged) with its stock. Lines can be restored one by one. */
export async function deletePurchase(db: Db, id: number, userId?: number) {
  return db.transaction(async (tx) => {
    const lines = await tx
      .select({ id: expenses.id })
      .from(expenses)
      .where(and(eq(expenses.purchaseId, id), isNull(expenses.deletedAt)));
    for (const l of lines) await deleteExpense(tx, l.id, userId);
  });
}

export type PurchaseSummary = Awaited<ReturnType<typeof listPurchases>>[number];

/**
 * Purchases list: one row per invoice, newest first. An invoice is shown while it has a line;
 * its total is in its own currency, `totalUsd` for sums.
 */
export async function listPurchases(db: Db, opts: { supplierId?: number } = {}) {
  const lines = (await listExpenses(db)).filter(
    (l) => l.isPurchase && l.purchaseId != null && (opts.supplierId == null || l.supplierId === opts.supplierId),
  );
  const ids = [...new Set(lines.map((l) => l.purchaseId!))];
  if (!ids.length) return [];
  const heads = await db
    .select({ p: purchases, supplierName: suppliers.name })
    .from(purchases)
    .leftJoin(suppliers, eq(suppliers.id, purchases.supplierId))
    .where(inArray(purchases.id, ids))
    .orderBy(desc(purchases.spentOn), desc(purchases.id));
  return heads.map(({ p, supplierName }) =>
    summarize(
      p,
      supplierName,
      lines.filter((l) => l.purchaseId === p.id),
    ),
  );
}

function summarize(p: typeof purchases.$inferSelect, supplierName: string | null, lines: Line[]) {
  const total = lines.reduce((s, l) => s + l.amount, 0);
  const editedAt = lines.reduce<Date | null>((m, l) => (l.editedAt && (!m || l.editedAt > m) ? l.editedAt : m), null);
  return {
    ...p,
    supplierName,
    lines,
    total,
    totalUsd: lines.reduce((s, l) => s + l.amount * l.rateToUsd, 0),
    categories: [...new Set(lines.map((l) => l.category))],
    editedAt,
  };
}

/** One invoice with its lines, for its page. Null when it doesn't exist or has no line left. */
export async function getPurchase(db: Db, id: number) {
  const [head] = await db
    .select({ p: purchases, supplierName: suppliers.name })
    .from(purchases)
    .leftJoin(suppliers, eq(suppliers.id, purchases.supplierId))
    .where(eq(purchases.id, id));
  if (!head) return null;
  const lines = (await listExpenses(db)).filter((l) => l.purchaseId === id).reverse();
  if (!lines.length) return null;
  return summarize(head.p, head.supplierName, lines);
}
