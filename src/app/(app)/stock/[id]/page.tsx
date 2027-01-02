import { and, asc, eq, isNull } from "drizzle-orm";
import { notFound, redirect } from "next/navigation";
import { ActionForm } from "@/components/form/action-form";
import { NumberField, SegmentedField, TextField } from "@/components/form/fields";
import { Icon } from "@/components/shell/icons";
import { FitPartForm, FittedPanel, FittedTable } from "@/components/machines/parts-fitted";
import { Callout, Card, ConfirmButton, HistoryList, PageHeader, Panel, buttonClass } from "@/components/ui";
import { Link } from "@/components/ui/link";
import { db } from "@/db";
import { machines, stockItems } from "@/db/schema";
import { isOwner, requireUser } from "@/server/auth/session";
import { partsFitted } from "@/server/machines/parts";
import { movementsOf, onHand } from "@/server/stock/ledger";
import { shortDate } from "@/lib/format";
import { DataTable } from "@/components/ui/data-table";
import { historyFor } from "@/server/edits/engine";
import { deleteStockItemAction, saveStockItemAction } from "@/server/stock/actions";
import { stockItemDeleteCheck } from "@/server/stock/items";

const s = (v: unknown) => (v == null ? "" : String(v));

/** Edit a filament or packaging/other stock item (Dec 28). Products and parts are edited on their product. */
export default async function StockItemPage({ params, searchParams }: PageProps<"/stock/[id]">) {
  const me = await requireUser();
  const id = Number((await params).id);
  const sp = await searchParams;
  const fittedNote = sp.fitted;
  const error = typeof sp.error === "string" ? sp.error : null;
  const [item] = Number.isInteger(id) ? await db().select().from(stockItems).where(eq(stockItems.id, id)) : [];
  if (!item || item.deletedAt) notFound();
  if (item.productId != null) redirect(`/products/${item.productId}`);
  const filament = item.type === "filament";
  const unit = filament ? "g" : "pcs";
  const part = item.type === "machine_part";
  const [history, fitted, have, machineOptions, delCheck, moves] = await Promise.all([
    historyFor(db(), "stock_items", id),
    part ? partsFitted(db(), { stockItemId: id }) : [],
    part ? onHand(db(), id) : 0,
    part
      ? db()
          .select({ value: machines.id, label: machines.name })
          .from(machines)
          .where(and(isNull(machines.deletedAt), eq(machines.status, "active")))
          .orderBy(asc(machines.name))
      : [],
    isOwner(me) ? stockItemDeleteCheck(db(), id) : null,
    movementsOf(db(), id),
  ]);
  type Move = (typeof moves)[number];
  const qty = (n: number, sign = false) =>
    `${sign && n > 0 ? "+" : ""}${n < 0 ? "−" : ""}${Math.abs(Math.round(n)).toLocaleString("en-US")}${filament ? " g" : ""}`;
  const shown = moves.slice(0, 100);
  const del = delCheck ? (
    <ConfirmButton
      variant="quiet"
      className="text-danger hover:text-danger"
      title={delCheck.blockers.length ? `${item.name} can't be deleted yet` : `Delete ${item.name}?`}
      blocked={delCheck.blockers.length > 0}
      body={
        delCheck.blockers.length ? (
          <ul className="flex list-disc flex-col gap-1.5 pl-5">
            {delCheck.blockers.map((b) => (
              <li key={b}>{b}</li>
            ))}
          </ul>
        ) : (
          <p>
            It leaves Stock and the purchase and print pickers. Past prints, purchases and costs keep their numbers.
            Change history keeps a copy you can restore.
          </p>
        )
      }
      confirmLabel="Delete stock item"
      action={deleteStockItemAction.bind(null, id)}
    >
      <Icon name="close" size={15} />
      Delete
    </ConfirmButton>
  ) : null;
  return (
    <div className="flex max-w-content flex-col gap-5">
      <PageHeader
        back={{ href: "/stock", label: "Stock" }}
        title={item.name}
        description={
          part
            ? `Machine part · ${have} in stock. Fit one when it goes into a machine; it leaves stock and is logged there.`
            : "Past prints, purchases and costs stay linked to this item and show the new name."
        }
        action={
          isOwner(me) ? (
            <>
              {del}
              <Link href={`/stock/adjust?item=${id}`} className={buttonClass("secondary")}>
                <Icon name="edit" size={15} />
                Adjust stock
              </Link>
            </>
          ) : undefined
        }
      />
      {error ? <Callout tone="danger">{error}</Callout> : null}
      {typeof fittedNote === "string" ? <Callout tone="success">{fittedNote}</Callout> : null}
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
          kind: item.type,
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
          {item.type === "consumable" || item.type === "other" ? (
            <SegmentedField
              name="kind"
              label="Kind"
              options={[
                { value: "consumable", label: "Packaging" },
                { value: "other", label: "Other stock" },
              ]}
              hint="Packaging can be a product's box. Other stock (magnets, screws) can't."
            />
          ) : null}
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
      {part ? (
        <>
          <Card className="flex flex-col gap-4">
            <h2 className="text-xs font-semibold tracking-wider text-ink-muted uppercase">Fit to a machine</h2>
            {have <= 0 ? (
              <p className="text-sm text-ink-muted">
                None in stock.{" "}
                <Link
                  href="/purchases/new?category=machine_part"
                  className="inline-flex min-h-tap items-center font-medium text-action underline lg:min-h-6"
                >
                  Add a purchase
                </Link>{" "}
                first.
              </p>
            ) : machineOptions.length ? (
              <FitPartForm
                fixed={{ stockItemId: id }}
                options={machineOptions.map((m) => ({ value: String(m.value), label: m.label }))}
                back="part"
              />
            ) : (
              <p className="text-sm text-ink-muted">No active machines. Add one under Machines first.</p>
            )}
          </Card>
          <FittedPanel rows={fitted}>
            <FittedTable rows={fitted} show="machine" owner={isOwner(me)} back={`/stock/${id}`} />
          </FittedPanel>
        </>
      ) : null}
      <Panel title="Movements" titleId="stock-item-movements">
        <DataTable<Move>
          id="stock-movements"
          label={`Stock movements of ${item.name}`}
          rows={shown}
          rowKey={(m) => m.id}
          rowHref={(m) => m.href ?? undefined}
          columns={[
            { key: "what", header: "What", cell: (m) => m.what },
            { key: "when", header: "Date", cell: (m) => shortDate(m.movedAt) },
            { key: "from", header: "From", cell: (m) => m.source ?? "—", truncate: true },
            {
              key: "amount",
              header: "Change",
              numeric: true,
              cell: (m) => <span className={m.amount < 0 ? "text-danger" : undefined}>{qty(m.amount, true)}</span>,
            },
            { key: "after", header: "On hand", numeric: true, cell: (m) => qty(m.after) },
          ]}
          phoneRow={(m) => ({
            title: m.what,
            subtitle: (
              <>
                {shortDate(m.movedAt)}
                {m.source ? ` · ${m.source}` : null}
              </>
            ),
            trailing: (
              <span className="text-right tabular-nums">
                <span className={m.amount < 0 ? "text-danger" : undefined}>{qty(m.amount, true)}</span>
                <span className="block text-xs text-ink-muted">{qty(m.after)} after</span>
              </span>
            ),
          })}
          empty="No stock has come in or gone out yet."
        />
        {moves.length > shown.length ? (
          <p className="px-4 py-3 text-xs text-ink-muted">
            Showing the latest {shown.length} of {moves.length}.
          </p>
        ) : null}
      </Panel>
      <Panel title="History" titleId="stock-item-history">
        <HistoryList entries={history} />
      </Panel>
    </div>
  );
}
