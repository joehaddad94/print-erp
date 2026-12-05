import { notFound } from "next/navigation";
import { PAID_WITH } from "@/components/expenses/paid-with";
import { Icon } from "@/components/shell/icons";
import {
  Badge,
  ConfirmButton,
  DataTable,
  EditedMarker,
  HistoryList,
  InlineDetails,
  Money,
  PageHeader,
  Panel,
  buttonClass,
  type Column,
} from "@/components/ui";
import { Link } from "@/components/ui/link";
import { db } from "@/db";
import { formatMoney } from "@/lib/money";
import { requireUser } from "@/server/auth/session";
import { historyFor } from "@/server/edits/engine";
import { CATEGORY_LABELS } from "@/server/expenses/schema";
import { deletePurchaseAction, updatePurchaseFieldAction } from "@/server/purchases/actions";
import { getPurchase } from "@/server/purchases/service";
import { listSuppliers } from "@/server/suppliers/service";

type Line = NonNullable<Awaited<ReturnType<typeof getPurchase>>>["lines"][number];
const usd = (n: number) => formatMoney(n, "USD");
const day = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
const name = (l: Line) => l.boughtName ?? CATEGORY_LABELS[l.category];
const qty = (l: Line) =>
  l.category === "machine"
    ? "1"
    : l.purchaseQty == null
      ? "—"
      : `${Number(l.purchaseQty).toLocaleString("en-US")} ${l.unit === "grams" ? "g" : "pcs"}`;
const unitPrice = (l: Line) =>
  l.purchaseQty
    ? l.unit === "grams"
      ? `${usd((l.amount * l.rateToUsd * 1000) / l.purchaseQty)}/kg`
      : `${usd((l.amount * l.rateToUsd) / l.purchaseQty)} each`
    : "—";

/**
 * One purchase invoice (Joe, Dec 4): its items, each opening its own edit (logged, D13), and
 * click-to-edit details that every item follows. Delete removes every item and its stock.
 */
export default async function PurchasePage({ params }: PageProps<"/purchases/[id]">) {
  await requireUser();
  const id = Number((await params).id);
  const p = Number.isInteger(id) ? await getPurchase(db(), id) : null;
  if (!p) notFound();
  const [suppliers, history] = await Promise.all([listSuppliers(db()), historyFor(db(), "purchases", id)]);
  const n = p.lines.length;
  const machineOnly = p.categories.every((c) => c === "machine");
  const columns: Column<Line>[] = [
    {
      key: "item",
      header: "Item",
      cell: (l) => (
        <span className="flex flex-wrap items-center gap-2">
          {/* The first cell is already the row's link (DataTable). */}
          <span className="font-medium">{name(l)}</span>
          {l.brand ? <span className="text-ink-muted">{l.brand}</span> : null}
          <EditedMarker at={l.editedAt} />
        </span>
      ),
    },
    { key: "type", header: "Type", cell: (l) => <Badge>{CATEGORY_LABELS[l.category]}</Badge> },
    { key: "qty", header: "Quantity", numeric: true, cell: qty },
    { key: "unit", header: "Unit price", numeric: true, lo: true, cell: unitPrice },
    {
      key: "total",
      header: "Line total",
      numeric: true,
      cell: (l) => <Money amount={l.amount} currency={l.currency} rateToUsd={l.rateToUsd} />,
    },
  ];
  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        back={{ href: "/purchases", label: "Purchases" }}
        title={p.supplierName ?? "Purchase"}
        description={[day(p.spentOn), p.reference ? `Invoice ${p.reference}` : null, `${n} item${n === 1 ? "" : "s"}`]
          .filter(Boolean)
          .join(" · ")}
        badges={p.editedAt ? <EditedMarker at={p.editedAt} /> : undefined}
        action={
          machineOnly ? undefined : (
            <Link href={`/purchases/${id}/add`} className={buttonClass("secondary")}>
              <Icon name="plus" size={15} />
              Add item
            </Link>
          )
        }
      />
      <div className="grid items-start gap-5 lg:grid-aside">
        <Panel title="Items" titleId="purchase-items" count={n} flush>
          <DataTable
            id="purchase-items"
            label="Items on this purchase"
            columns={columns}
            rows={p.lines}
            rowKey={(l) => l.id}
            rowHref={(l) => `/expenses/${l.id}`}
            phoneRow={(l) => ({
              title: `${name(l)}${l.brand ? ` · ${l.brand}` : ""}${l.purchaseQty ? ` · ${qty(l)}` : ""}`,
              subtitle: [CATEGORY_LABELS[l.category], unitPrice(l)].filter((x) => x !== "—").join(" · "),
              trailing: <Money amount={l.amount} currency={l.currency} rateToUsd={l.rateToUsd} />,
              badge: l.editedAt ? <EditedMarker at={l.editedAt} /> : undefined,
            })}
          />
          <div className="flex items-baseline justify-between gap-4 border-t border-border px-4 py-3 text-md font-semibold">
            <span>Total</span>
            <span className="text-right tabular-nums">
              {formatMoney(p.total, p.currency)}
              {p.currency !== "USD" ? (
                <span className="block text-xs font-normal text-ink-muted">{usd(p.totalUsd)}</span>
              ) : null}
            </span>
          </div>
        </Panel>
        <div className="flex min-w-0 flex-col gap-5">
          <Panel title="Details" titleId="purchase-details">
            <InlineDetails
              save={updatePurchaseFieldAction.bind(null, id)}
              footer="Every item on this purchase follows these. Tap a value to change it."
              rows={[
                { field: "spentOn", label: "Date", value: p.spentOn, placeholder: "YYYY-MM-DD" },
                {
                  field: "supplierId",
                  label: "Supplier",
                  value: p.supplierId == null ? "" : String(p.supplierId),
                  options: [
                    { value: "", label: "None" },
                    ...suppliers.map((s) => ({ value: String(s.id), label: s.name })),
                  ],
                },
                {
                  field: "paymentMethod",
                  label: "Paid with",
                  value: p.paymentMethod ?? "",
                  options: [{ value: "", label: "Not set" }, ...PAID_WITH],
                },
                {
                  field: "currency",
                  label: "Currency",
                  value: p.currency,
                  options: [
                    { value: "USD", label: "USD" },
                    { value: "LBP", label: "LBP" },
                  ],
                },
                ...(p.currency === "LBP"
                  ? [
                      {
                        field: "lbpRate",
                        label: "LBP per USD",
                        value: String(Math.round(1 / p.rateToUsd)),
                        inputMode: "decimal" as const,
                      },
                    ]
                  : []),
                { field: "reference", label: "Invoice no.", value: p.reference ?? "", placeholder: "Optional" },
                { field: "notes", label: "Notes", value: p.notes ?? "", wide: true, placeholder: "Optional" },
              ]}
            />
          </Panel>
          {history.length ? (
            <Panel title="History" titleId="purchase-history">
              <HistoryList entries={history} />
            </Panel>
          ) : null}
          <ConfirmButton
            variant="quiet"
            className="self-start text-danger hover:text-danger"
            title="Delete this purchase?"
            body={`All ${n} item${n === 1 ? "" : "s"} and the stock they added are removed. Change history can bring items back.`}
            confirmLabel="Delete purchase"
            action={deletePurchaseAction.bind(null, id)}
          >
            Delete purchase
          </ConfirmButton>
        </div>
      </div>
    </div>
  );
}
