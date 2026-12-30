import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type * as schema from "@/db/schema";
import { editLog, products, stockItems, users } from "@/db/schema";
import { describePrintEdit } from "@/lib/printing/history";
import type { Job } from "./service";

type Db = PostgresJsDatabase<typeof schema>;

/**
 * Everything edited on one print (audit Dec 30): the print itself, its plate lines and its
 * filament lines, newest first, with who made each change.
 */
export async function printHistory(db: Db, job: Job) {
  const itemIds = job.items.map((i) => i.line.id);
  const filamentIds = job.filaments.map((f) => f.line.id);
  const rows = await db
    .select({
      id: editLog.id,
      tableName: editLog.tableName,
      rowId: editLog.rowId,
      field: editLog.field,
      oldValue: editLog.oldValue,
      newValue: editLog.newValue,
      editedAt: editLog.editedAt,
      action: editLog.action,
      by: users.username,
    })
    .from(editLog)
    .leftJoin(users, eq(users.id, editLog.editedBy))
    .where(
      or(
        and(eq(editLog.tableName, "print_jobs"), eq(editLog.rowId, job.id)),
        itemIds.length ? and(eq(editLog.tableName, "print_job_items"), inArray(editLog.rowId, itemIds)) : undefined,
        filamentIds.length
          ? and(eq(editLog.tableName, "print_job_filaments"), inArray(editLog.rowId, filamentIds))
          : undefined,
      ),
    )
    .orderBy(desc(editLog.editedAt), desc(editLog.id));
  const productIds = new Set<number>();
  for (const r of rows)
    if (r.field === "product_id")
      for (const v of [r.oldValue, r.newValue]) if (typeof v === "number") productIds.add(v);
  const names: Record<number, string> = {};
  if (productIds.size)
    for (const p of await db
      .select({ id: products.id, name: products.name, variant: products.variant })
      .from(products)
      .where(inArray(products.id, [...productIds])))
      names[p.id] = p.variant ? `${p.name} (${p.variant})` : p.name;
  const usedFilaments = new Set<number>();
  for (const r of rows)
    if (r.field === "filament_id")
      for (const v of [r.oldValue, r.newValue]) if (typeof v === "number") usedFilaments.add(v);
  const filamentNames: Record<number, string> = {};
  if (usedFilaments.size)
    for (const f of await db
      .select({ id: stockItems.id, name: stockItems.name })
      .from(stockItems)
      .where(inArray(stockItems.id, [...usedFilaments])))
      filamentNames[f.id] = f.name;
  // A product change renames the line: name it after the product it has now.
  const lineName = (table: string, rowId: number) => {
    if (table === "print_job_items") {
      const i = job.items.find((x) => x.line.id === rowId);
      return i ? (i.productVariant ? `${i.productName} (${i.productVariant})` : i.productName) : null;
    }
    if (table === "print_job_filaments") return job.filaments.find((x) => x.line.id === rowId)?.name ?? null;
    return null;
  };
  // Only lines with more than one plate or filament line need the name.
  const named = (table: string) =>
    (table === "print_job_items" && job.items.length > 1) ||
    (table === "print_job_filaments" && job.filaments.length > 1);
  return rows.flatMap((r) => {
    const d = describePrintEdit({
      ...r,
      lineName: named(r.tableName) || r.field === "qty_good" ? lineName(r.tableName, r.rowId) : null,
      productNames: names,
      filamentNames,
    });
    return d ? [{ id: r.id, at: r.editedAt, by: r.by, ...d }] : [];
  });
}

/** Latest edit per print, counting its plate and filament lines too (the ✎ Edited marker). */
export async function printsEditedAt(db: Db, jobIds: number[]): Promise<Map<number, Date>> {
  const out = new Map<number, Date>();
  if (!jobIds.length) return out;
  const rows = await db.execute<{ job_id: number; at: Date | string }>(sql`
    select job_id, max(edited_at) as at from (
      select e.row_id as job_id, e.edited_at from edit_log e
        where e.table_name = 'print_jobs' and e.row_id in ${jobIds}
      union all
      select i.print_job_id, e.edited_at from edit_log e join print_job_items i on i.id = e.row_id
        where e.table_name = 'print_job_items' and i.print_job_id in ${jobIds}
      union all
      select f.print_job_id, e.edited_at from edit_log e join print_job_filaments f on f.id = e.row_id
        where e.table_name = 'print_job_filaments' and f.print_job_id in ${jobIds}
    ) x group by job_id`);
  for (const r of rows) out.set(Number(r.job_id), new Date(r.at));
  return out;
}
