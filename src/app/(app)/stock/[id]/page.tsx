import { eq } from "drizzle-orm";
import { notFound, redirect } from "next/navigation";
import { ActionForm } from "@/components/form/action-form";
import { NumberField, TextField } from "@/components/form/fields";
import { Icon } from "@/components/shell/icons";
import { Card, HistoryList, PageHeader, Panel, buttonClass } from "@/components/ui";
import { Link } from "@/components/ui/link";
import { db } from "@/db";
import { stockItems } from "@/db/schema";
import { isOwner, requireUser } from "@/server/auth/session";
import { historyFor } from "@/server/edits/engine";
import { saveStockItemAction } from "@/server/stock/actions";

const s = (v: unknown) => (v == null ? "" : String(v));

/** Edit a filament or packaging/other stock item (Dec 28). Products and parts are edited on their product. */
export default async function StockItemPage({ params }: PageProps<"/stock/[id]">) {
  const me = await requireUser();
  const id = Number((await params).id);
  const [item] = Number.isInteger(id) ? await db().select().from(stockItems).where(eq(stockItems.id, id)) : [];
  if (!item || item.deletedAt) notFound();
  if (item.productId != null) redirect(`/products/${item.productId}`);
  const filament = item.type === "filament";
  const unit = filament ? "g" : "pcs";
  const history = await historyFor(db(), "stock_items", id);
  return (
    <div className="flex max-w-content flex-col gap-5">
      <PageHeader
        back={{ href: "/stock", label: "Stock" }}
        title={item.name}
        description="Past prints, purchases and costs stay linked to this item and show the new name."
        action={
          isOwner(me) ? (
            <Link href={`/stock/adjust?item=${id}`} className={buttonClass("secondary")}>
              <Icon name="edit" size={15} />
              Adjust stock
            </Link>
          ) : undefined
        }
      />
      <ActionForm
        key={item.updatedAt.toISOString()}
        action={saveStockItemAction.bind(null, id, filament)}
        submitLabel="Save stock item"
        cancelHref="/stock"
        defaults={{
          material: s(item.material),
          color: s(item.color),
          name: item.name,
          reorderLevel: s(item.reorderLevel),
          emptySpoolWeightG: s(item.emptySpoolWeightG),
        }}
      >
        <Card className="flex flex-col gap-4">
          {filament ? (
            <>
              <div className="grid grid-cols-2 gap-3">
                <TextField name="material" label="Material" />
                <TextField name="color" label="Colour" />
              </div>
              <p className="text-xs text-ink-muted">
                The name is the material and colour together. Start print suggests filament whose material matches the
                G-code.
              </p>
            </>
          ) : (
            <TextField name="name" label="Name" />
          )}
          <div className="grid grid-cols-2 gap-3">
            <NumberField
              name="reorderLevel"
              label="Warn me below"
              optional
              suffix={unit}
              hint="Shows “Low” in Stock and on Today."
            />
            {filament ? <NumberField name="emptySpoolWeightG" label="Empty spool weight" optional suffix="g" /> : null}
          </div>
        </Card>
      </ActionForm>
      <Panel title="History" titleId="stock-item-history">
        <HistoryList entries={history} />
      </Panel>
    </div>
  );
}
