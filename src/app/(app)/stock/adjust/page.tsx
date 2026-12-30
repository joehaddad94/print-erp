import { asc, isNull } from "drizzle-orm";
import { AdjustForm } from "@/components/stock/adjust-form";
import { Badge, PageHeader } from "@/components/ui";
import { db } from "@/db";
import { stockItems } from "@/db/schema";
import { requireOwner } from "@/server/auth/session";
import { ADJUST_REASONS } from "@/server/stock/adjust";
import { onHandAndAverage } from "@/server/stock/ledger";

/** R6 Adjust stock (owner only). Replaces Weigh filament. */
export default async function AdjustStockPage({ searchParams }: PageProps<"/stock/adjust">) {
  await requireOwner();
  const sp = await searchParams;
  const rows = await db()
    .select({
      id: stockItems.id,
      name: stockItems.name,
      type: stockItems.type,
      unit: stockItems.unit,
      color: stockItems.color,
      emptySpoolWeightG: stockItems.emptySpoolWeightG,
    })
    .from(stockItems)
    .where(isNull(stockItems.deletedAt))
    .orderBy(asc(stockItems.name));
  const levels = await onHandAndAverage(
    db(),
    rows.map((r) => r.id),
  );
  const items = rows.map((r) => ({
    ...r,
    onHand: levels.get(r.id)?.onHand ?? 0,
    avgCostUsd: levels.get(r.id)?.avg ?? null,
  }));
  const pre = typeof sp.item === "string" && items.some((i) => String(i.id) === sp.item) ? sp.item : null;
  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        back={{ href: "/stock", label: "Stock" }}
        title="Adjust stock"
        badges={<Badge>Owner only</Badge>}
        description="Correct what the app thinks you have. Every adjustment needs a reason and shows in Change history."
      />
      <AdjustForm items={items} reasons={ADJUST_REASONS} initialId={pre} />
    </div>
  );
}
