import { Pills } from "@/components/money/pills";
import { Icon } from "@/components/shell/icons";
import { Badge, Callout, DataTable, EmptyState, PageHeader, Panel, buttonClass, type Column } from "@/components/ui";
import { Link } from "@/components/ui/link";
import { cn } from "@/lib/cn";
import { db } from "@/db";
import { isLow, swatch } from "@/lib/filament";
import { formatMoney } from "@/lib/money";
import { stockList } from "@/server/assembly/service";
import { isOwner, requireUser } from "@/server/auth/session";
import { appDefaults } from "@/server/settings/service";

type Row = Awaited<ReturnType<typeof stockList>>[number];

const GROUPS = [
  { type: "finished_product", key: "products", title: "Products", item: "Product" },
  { type: "printed_part", key: "parts", title: "Parts", item: "Part" },
  { type: "filament", key: "filament", title: "Filament", item: "Filament" },
  { type: "consumable", key: "packaging", title: "Packaging", item: "Item" },
  { type: "machine_part", key: "machine-parts", title: "Machine parts", item: "Part" },
  { type: "other", key: "other", title: "Other", item: "Item" },
] as const;

const usd = (n: number) => formatMoney(n, "USD");
const fmt = (n: number, unit: string) =>
  `${Number(n.toFixed(unit === "grams" ? 1 : 0)).toLocaleString("en-US")} ${unit === "grams" ? "g" : "pcs"}`;
/** Products and parts are always pieces: bare numbers, like the prototype. */
const pcs = (n: number) => (n < 0 ? `−${(-n).toLocaleString("en-US")}` : n.toLocaleString("en-US"));
const red = (n: number) => (n < 0 ? "font-semibold text-danger" : "");
const avg = (s: Row) =>
  s.avgCostUsd == null ? "—" : s.unit === "grams" ? `${usd(s.avgCostUsd * 1000)}/kg` : `${usd(s.avgCostUsd)} each`;
const value = (s: Row) => (s.valueUsd == null ? "—" : usd(s.valueUsd));

function Swatch({ color }: { color: string | null }) {
  const c = swatch(color);
  return (
    <span
      aria-hidden="true"
      className="inline-block size-3 shrink-0 rounded-full border border-border-strong"
      style={c ? { background: c } : undefined}
    />
  );
}

/** Stock (prototype /stock): one panel per kind with filter pills; what's free after reservations. */
export default async function StockPage({ searchParams }: PageProps<"/stock">) {
  const me = await requireUser();
  const sp = await searchParams;
  const adjusted = sp.adjusted;
  const [rows, defs] = await Promise.all([stockList(db()), appDefaults(db())]);
  const low = (s: Row) => isLow(s, defs.lowFilamentG);
  const picked = GROUPS.find((g) => g.key === sp.show)?.key;

  // Dec 28: a product in several colours has a row per colour; its stock from before colours says so.
  const coloured = new Set(rows.filter((r) => r.productId != null && r.color != null).map((r) => r.productId));
  const noColour = (s: Row) => s.productId != null && s.color == null && coloured.has(s.productId);
  // Pieces tables with any coloured row keep a swatch slot on every row, so names line up.
  const slotted = new Set(rows.filter((r) => r.productId != null && r.color != null).map((r) => r.type));
  const lead = (s: Row) =>
    s.type === "filament" || s.color ? (
      <Swatch color={s.color} />
    ) : slotted.has(s.type) ? (
      <span aria-hidden="true" className="inline-block size-3 shrink-0" />
    ) : null;
  const name = (s: Row) => (
    <span className="flex items-center gap-2">
      {lead(s)}
      <span className="font-medium">
        {s.name}
        {noColour(s) ? <span className="font-normal text-ink-muted"> · No colour</span> : null}
      </span>
    </span>
  );
  /** Phone title: the product alone; its colour moves to the subtitle so it is never cut off. */
  const base = (s: Row) =>
    s.color && s.name.endsWith(` · ${s.color}`) ? s.name.slice(0, -` · ${s.color}`.length) : s.name;
  const pieceNote = (s: Row) =>
    s.available < 0 ? (
      <span className="text-xs font-medium text-danger">{pcs(-s.available)} short</span>
    ) : s.reserved > 0 ? (
      <span className="text-xs text-ink-muted">{pcs(s.reserved)} reserved</span>
    ) : s.onHand > 0 ? (
      <span className="text-xs text-ink-muted">free</span>
    ) : null;
  const pieceColumns = (item: string): Column<Row>[] => [
    { key: "name", header: item, cell: name },
    {
      key: "onHand",
      header: "In stock",
      numeric: true,
      cell: (s) => <span className={red(s.onHand)}>{pcs(s.onHand)}</span>,
    },
    { key: "reserved", header: "Reserved", numeric: true, lo: true, cell: (s) => pcs(s.reserved) },
    {
      key: "free",
      header: "Free",
      numeric: true,
      cell: (s) => <span className={red(s.available)}>{pcs(s.available)}</span>,
    },
    { key: "cost", header: "Cost each", numeric: true, cell: (s) => (s.avgCostUsd == null ? "—" : usd(s.avgCostUsd)) },
    { key: "value", header: "Value", numeric: true, lo: true, cell: value },
  ];
  const supplyColumns = (item: string): Column<Row>[] => [
    { key: "name", header: item, cell: name },
    {
      key: "left",
      header: "Left",
      numeric: true,
      cell: (s) => <span className={s.onHand < 0 ? "font-semibold text-danger" : ""}>{fmt(s.onHand, s.unit)}</span>,
    },
    { key: "low", header: "", cell: (s) => (low(s) ? <Badge tone="warning">Low</Badge> : null) },
    { key: "avg", header: "Avg price", numeric: true, cell: avg },
    { key: "value", header: "Value", numeric: true, cell: value },
  ];

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Stock"
        description="Purchases and finished prints add stock. Sales take it out."
        action={
          <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
            {isOwner(me) ? (
              <Link href="/stock/adjust" className={buttonClass("secondary")}>
                <Icon name="edit" size={15} />
                Adjust stock
              </Link>
            ) : null}
            <Link href="/stock/new" className={cn(buttonClass("secondary"), !isOwner(me) && "col-span-2")}>
              <Icon name="plus" size={15} />
              New stock item
            </Link>
            <Link href="/purchases/new" className={cn(buttonClass("primary"), "col-span-2")}>
              <Icon name="plus" size={15} />
              Buy
            </Link>
          </div>
        }
      />
      {typeof adjusted === "string" ? <Callout tone="success">{adjusted}</Callout> : null}
      {rows.length === 0 ? (
        <EmptyState title="Nothing in stock yet">Purchases and finished prints add stock.</EmptyState>
      ) : (
        <Pills
          current={picked}
          base="/stock"
          param="show"
          all={false}
          options={GROUPS.map((g) => [g.key, g.title, rows.filter((r) => r.type === g.type).length] as const)}
        />
      )}
      {GROUPS.filter((g) => !picked || g.key === picked).map((g) => {
        const items = rows.filter((r) => r.type === g.type);
        if (!items.length) return null;
        const pieces = g.type === "finished_product" || g.type === "printed_part";
        return (
          <Panel key={g.type} title={g.title} titleId={`stock-${g.key}`} count={items.length} flush>
            <DataTable
              id={`stock-${g.key}`}
              label={g.title}
              columns={pieces ? pieceColumns(g.item) : supplyColumns(g.item)}
              rows={items}
              rowKey={(s) => s.id}
              rowHref={(s) => (pieces ? `/products/${s.productId}` : `/stock/${s.id}`)}
              phoneRow={(s) => {
                const each = s.avgCostUsd == null ? null : `${usd(s.avgCostUsd)} each`;
                const colour = s.color ?? (noColour(s) ? "No colour" : null);
                return {
                  title: (
                    <span className="flex items-center gap-2">
                      {lead(s)}
                      {pieces ? base(s) : s.name}
                    </span>
                  ),
                  subtitle: pieces ? [colour, each].filter(Boolean).join(" · ") || undefined : avg(s),
                  trailing: (
                    <span className="flex flex-col items-end">
                      <span className={cn("font-semibold tabular-nums", s.onHand < 0 && "text-danger")}>
                        {pieces ? pcs(s.onHand) : fmt(s.onHand, s.unit)}
                      </span>
                      {pieces ? pieceNote(s) : low(s) ? <Badge tone="warning">Low</Badge> : null}
                    </span>
                  ),
                };
              }}
            />
          </Panel>
        );
      })}
    </div>
  );
}
