import { Icon } from "@/components/shell/icons";
import { StatStrip } from "@/components/money/month-stats";
import {
  ColumnsMenu,
  DataTable,
  EditedMarker,
  EmptyState,
  FilterBar,
  Money,
  PageHeader,
  Panel,
  buttonClass,
  matches,
  type Column,
} from "@/components/ui";
import { Link } from "@/components/ui/link";
import { db } from "@/db";
import { formatMoney } from "@/lib/money";
import { requireUser } from "@/server/auth/session";
import { PAID_WITH } from "@/components/expenses/paid-with";
import { CATEGORY_LABELS, PURCHASE_CATEGORIES } from "@/server/expenses/schema";
import { listPurchases, type PurchaseSummary } from "@/server/purchases/service";

type PurchaseCategory = (typeof PURCHASE_CATEGORIES)[number];

type Row = PurchaseSummary;
const usd = (n: number) => formatMoney(n, "USD");
const month = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Beirut" }).slice(0, 7);
const lineName = (l: Row["lines"][number]) => l.boughtName ?? CATEGORY_LABELS[l.category];
/** "PLA Black, PLA White +2": what's on the invoice at a glance. */
const itemsText = (p: Row) => {
  const names = p.lines.map(lineName);
  return names.length > 2 ? `${names.slice(0, 2).join(", ")} +${names.length - 2}` : names.join(", ");
};
const count = (n: number) => `${n} item${n === 1 ? "" : "s"}`;
const paidWith = (v: string | null) => PAID_WITH.find((o) => o.value === v)?.label ?? "—";

/**
 * R7 Purchases: one row per invoice (Joe, Dec 4); open one to see its items. What you buy goes
 * into stock or becomes a machine. Its cost reaches profit when you print and sell.
 */
export default async function PurchasesPage({ searchParams }: PageProps<"/purchases">) {
  await requireUser();
  const sp = await searchParams;
  const q = typeof sp.q === "string" ? sp.q : undefined;
  const all = await listPurchases(db());
  const cat = PURCHASE_CATEGORIES.find((x) => x === sp.category);
  const found = all.filter(
    (p) =>
      matches(q, p.supplierName, p.reference, p.notes) ||
      p.lines.some((l) => matches(q, l.boughtName, l.brand, l.notes, l.description)),
  );
  const rows = cat ? found.filter((p) => p.categories.includes(cat)) : found;
  const lines = all.flatMap((p) => p.lines).filter((l) => l.spentOn.startsWith(month()));
  const now = all.filter((p) => p.spentOn.startsWith(month()));
  const sum = (xs: Row["lines"]) => xs.reduce((s, l) => s + l.amount * l.rateToUsd, 0);
  const of = (k: PurchaseCategory) => lines.filter((l) => l.category === k);
  const columns: Column<Row>[] = [
    { key: "date", header: "Date", cell: (p) => p.spentOn },
    {
      key: "supplier",
      header: "Supplier",
      cell: (p) => (
        <span className="flex flex-wrap items-center gap-2">
          <Link
            href={`/purchases/${p.id}`}
            className="inline-flex min-h-6 items-center font-medium text-action hover:underline"
          >
            {p.supplierName ?? "No supplier"}
          </Link>
          <EditedMarker at={p.editedAt} />
        </span>
      ),
    },
    { key: "items", header: "Items", truncate: true, cell: (p) => itemsText(p) },
    { key: "count", header: "Lines", numeric: true, cell: (p) => p.lines.length },
    {
      key: "total",
      header: "Total",
      numeric: true,
      cell: (p) => <Money amount={p.total} currency={p.currency} rateToUsd={p.rateToUsd} />,
    },
    { key: "paid", header: "Paid with", lo: true, cell: (p) => paidWith(p.paymentMethod) },
    { key: "ref", header: "Invoice no.", lo: true, cell: (p) => p.reference ?? "—" },
    { key: "notes", header: "Notes", lo: true, truncate: true, cell: (p) => p.notes ?? "—" },
  ];
  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Purchases"
        description="Things you buy that go into stock or become a machine. Their cost reaches profit when you print and sell."
        action={
          <Link href="/purchases/new" className={buttonClass("primary")}>
            <Icon name="plus" size={15} />
            Add purchase
          </Link>
        }
      />
      <StatStrip
        items={[
          {
            label: "Bought this month",
            value: usd(sum(lines)),
            note: `${now.length} purchase${now.length === 1 ? "" : "s"}`,
          },
          { label: "Filament", value: usd(sum(of("filament"))) },
          { label: "Packaging", value: usd(sum(of("packaging"))) },
          { label: "Machines and parts", value: usd(sum([...of("machine"), ...of("machine_part")])) },
        ]}
      />
      {all.length ? (
        <FilterBar
          base="/purchases"
          q={q}
          param="category"
          current={cat}
          placeholder="Search supplier, item or invoice no."
          right={
            <span className="hidden lg:block">
              <ColumnsMenu
                tableId="purchases"
                bordered
                pinned={["date"]}
                columns={columns.map(({ key, header }) => ({ key, header }))}
              />
            </span>
          }
          options={[
            { key: "", label: "All", count: found.length },
            ...PURCHASE_CATEGORIES.map((k) => ({
              key: k,
              label: k === "machine" ? "Machines" : k === "machine_part" ? "Machine parts" : CATEGORY_LABELS[k],
              count: found.filter((p) => p.categories.includes(k)).length,
            })),
          ]}
        />
      ) : null}
      {all.length === 0 ? (
        <EmptyState title="No purchases yet">
          Filament, packaging, machine parts and machines you buy show up here.
        </EmptyState>
      ) : (
        <Panel title="Purchases" titleId="purchases" count={rows.length} flush>
          <DataTable
            id="purchases"
            label="Purchases"
            wide
            menuOutside
            empty={q ? `Nothing matches “${q}”.` : "None of this kind yet."}
            columns={columns}
            rows={rows}
            rowKey={(p) => p.id}
            rowHref={(p) => `/purchases/${p.id}`}
            phoneRow={(p) => ({
              title: p.supplierName ?? "No supplier",
              subtitle: [p.spentOn, count(p.lines.length), itemsText(p)].join(" · "),
              trailing: <Money amount={p.total} currency={p.currency} rateToUsd={p.rateToUsd} />,
              badge: p.editedAt ? <EditedMarker at={p.editedAt} /> : undefined,
            })}
          />
        </Panel>
      )}
    </div>
  );
}
