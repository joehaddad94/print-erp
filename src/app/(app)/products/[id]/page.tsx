import { notFound } from "next/navigation";
import { PartsPanel } from "@/components/products/parts-panel";
import { ColourName, MoveColourForm } from "@/components/products/colour-stock";
import { moveColourAction } from "@/server/stock/actions";
import { filamentColourNames } from "@/server/stock/colours";
import { Icon } from "@/components/shell/icons";
import {
  Badge,
  Callout,
  ConfirmButton,
  DataTable,
  InlineDetails,
  PageHeader,
  Panel,
  StatStrip,
  Timeline,
  buttonClass,
} from "@/components/ui";
import { Link } from "@/components/ui/link";
import { db } from "@/db";
import { formatDuration, shortDate } from "@/lib/format";
import { formatMoney } from "@/lib/money";
import { isOwner, requireUser } from "@/server/auth/session";
import { deleteProductAction, updateProductFieldAction } from "@/server/products/actions";
import { productActivity, productDetail, productTable } from "@/server/products/catalogue";
import { packagingOptions, productDeleteCheck, productLabel } from "@/server/products/service";

const usd = (n: number) => formatMoney(n, "USD");
const TYPE = {
  product: { label: "Product", tone: "success" },
  assembled: { label: "Assembled", tone: "info" },
  part: { label: "Part", tone: "neutral" },
} as const;

/** Product (prototype /products/1): price, cost and profit, what prints it, who it is kept for, details. */
export default async function ProductPage({ params, searchParams }: PageProps<"/products/[id]">) {
  const owner = isOwner(await requireUser());
  const id = Number((await params).id);
  const error = (await searchParams).error;
  const p = Number.isInteger(id) ? await productDetail(db(), id) : null;
  if (!p) notFound();
  const [packaging, activity, all, check, filamentColours] = await Promise.all([
    packagingOptions(db()),
    productActivity(db(), id),
    productTable(db()),
    owner ? productDeleteCheck(db(), id) : null,
    filamentColourNames(db()),
  ]);
  const t = TYPE[p.type];
  const current = p.printedBy.find((r) => r.isCurrent);
  const printCost = p.avgCostUsd;
  const profit = p.salePriceUsd != null && p.costEachUsd != null ? p.salePriceUsd - p.costEachUsd : null;
  const sub = [
    p.type === "assembled"
      ? `Assembled from ${p.parts.length} part${p.parts.length === 1 ? "" : "s"}`
      : p.type === "part"
        ? "A part, assembled into products"
        : "Printed in one piece",
    p.packagingName,
  ]
    .filter(Boolean)
    .join(" · ");
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const del = check ? (
    <ConfirmButton
      variant="quiet"
      className="text-danger hover:text-danger"
      title={check.blockers.length ? `${p.name} can't be deleted yet` : `Delete ${p.name}?`}
      blocked={check.blockers.length > 0}
      body={
        check.blockers.length ? (
          <ul className="flex list-disc flex-col gap-1.5 pl-5">
            {check.blockers.map((b) => (
              <li key={b}>{b}</li>
            ))}
          </ul>
        ) : (
          <div className="flex flex-col gap-2">
            <p>
              It leaves Products, Start print and the order and recipe pickers. Past prints, sales and costs keep their
              numbers. Change history keeps a copy you can restore.
            </p>
            {check.onHand > 0 ? (
              <p className="font-medium text-warning">
                {plural(check.onHand, "piece")} in stock
                {check.stockValueUsd != null ? ` (${usd(check.stockValueUsd)})` : ""} are hidden with it, not written
                off. Restore brings them back.
              </p>
            ) : null}
            {check.recipeCount > 0 ? (
              <p>
                {check.recipeCount === 1
                  ? "The recipe that prints it is hidden too."
                  : `${check.recipeCount} recipes that print it are hidden too.`}
              </p>
            ) : null}
          </div>
        )
      }
      confirmLabel="Delete product"
      action={deleteProductAction.bind(null, id)}
    >
      <Icon name="close" size={15} />
      Delete
    </ConfirmButton>
  ) : null;
  const more =
    p.type === "assembled" ? (
      <Link href={`/assemble?product=${id}`} className={buttonClass("secondary")}>
        <Icon name="plus" size={15} />
        Assemble more
      </Link>
    ) : current ? (
      <Link href={`/print?recipe=${current.recipeId}`} className={buttonClass("secondary")}>
        <Icon name="plus" size={15} />
        Print more
      </Link>
    ) : null;
  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        back={{ href: "/products", label: "Products" }}
        title={p.variant ? `${p.name} · ${p.variant}` : p.name}
        badges={<Badge tone={t.tone}>{t.label}</Badge>}
        description={sub}
        action={
          del || more ? (
            <div className="flex gap-2">
              {del}
              {more}
            </div>
          ) : undefined
        }
      />
      {typeof error === "string" ? <Callout tone="danger">{error}</Callout> : null}
      <StatStrip
        label="Price and cost"
        items={[
          p.type === "part"
            ? { label: "Price", value: "Not sold", note: "parts are not sold" }
            : {
                label: "Price",
                value: p.salePriceUsd != null ? usd(p.salePriceUsd) : "No price",
                note: p.salePriceUsd != null ? "you set it" : "set it in Details",
                warn: p.salePriceUsd == null,
              },
          {
            label: "Cost each",
            value: p.costEachUsd != null ? usd(p.costEachUsd) : "—",
            note:
              printCost == null
                ? "after the first print"
                : p.type !== "part" && p.packagingCostUsd
                  ? `${p.type === "assembled" ? "parts" : "print"} ${usd(printCost)} + box ${usd(p.packagingCostUsd)}`
                  : "average in stock",
          },
          {
            label: "Profit each",
            value: profit != null ? usd(profit) : "—",
            note:
              profit != null && p.salePriceUsd ? `${Math.round((profit / p.salePriceUsd) * 100)}% margin` : undefined,
            accent: profit != null && profit > 0,
          },
          {
            label: "In stock",
            value: String(p.onHand),
            note:
              p.reserved > 0
                ? `${p.reserved >= p.onHand ? `all ${p.onHand}` : p.reserved} reserved · ${p.free} free`
                : `${p.free} free`,
          },
        ]}
      />
      <div className="grid items-start gap-5 lg:grid-detail">
        <div className="flex min-w-0 flex-col gap-5">
          {p.colours.length ? (
            <Panel title="Stock by colour" titleId="stock-by-colour" count={p.colours.length} flush>
              <DataTable
                id="stock-by-colour-table"
                label="Stock by colour"
                rows={p.colours}
                rowKey={(b) => b.stockItemId}
                columns={[
                  { key: "colour", header: "Colour", cell: (b) => <ColourName colour={b.colour} /> },
                  { key: "onHand", header: "In stock", numeric: true, cell: (b) => String(b.onHand) },
                  {
                    key: "reserved",
                    header: "Reserved",
                    numeric: true,
                    cell: (b) => (b.reserved > 0 ? String(b.reserved) : "—"),
                  },
                ]}
                phoneRow={(b) => ({
                  title: <ColourName colour={b.colour} />,
                  subtitle: b.reserved > 0 ? `${b.reserved} reserved` : undefined,
                  trailing: `${b.onHand} in stock`,
                })}
              />
              <p className="border-t border-border px-4 py-2.5 text-xs text-ink-muted">
                Prints go to stock in the colour picked at Start print. &ldquo;No colour&rdquo; is stock from before
                colours; orders for any colour reserve it first.
              </p>
              {owner ? (
                <div className="border-t border-border px-4 py-3">
                  <MoveColourForm
                    action={moveColourAction.bind(null, id)}
                    buckets={p.colours}
                    suggestions={[...p.colours.map((b) => b.colour ?? ""), ...filamentColours]}
                  />
                </div>
              ) : null}
            </Panel>
          ) : null}
          {p.type !== "assembled" ? (
            <Panel title="Printed by" titleId="printed-by" count={p.printedBy.length} flush>
              {p.printedBy.length ? (
                <ul className="divide-y divide-border">
                  {p.printedBy.map((r) => (
                    <li key={r.recipeId}>
                      <Link
                        href={`/recipes/${r.recipeId}`}
                        className="flex min-h-14 items-center gap-3 px-4 py-2.5 hover:bg-surface-muted"
                      >
                        <span className="grid size-8 shrink-0 place-items-center rounded-md bg-surface-muted text-ink-muted">
                          <Icon name="recipes" size={16} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium">
                            {r.name} v{r.version}
                            {r.isCurrent ? <span className="font-normal text-ink-muted"> · current</span> : null}
                          </span>
                          <span className="block truncate text-sm text-ink-muted">
                            {r.isCurrent
                              ? [
                                  `${r.qtyOnPlate} on the plate`,
                                  `${Number(r.gramsPerPiece.toFixed(1))} g each`,
                                  formatDuration(r.estimatedSeconds),
                                  r.perPieceUsd != null ? `cost ${usd(r.perPieceUsd)} each` : null,
                                ]
                                  .filter(Boolean)
                                  .join(" · ")
                              : `${r.qtyOnPlate} on the plate · old version`}
                          </span>
                        </span>
                        <span className="text-ink-muted">
                          <Icon name="chevron" size={16} />
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="px-4 py-4 text-sm text-ink-muted">
                  No recipe prints this yet.{" "}
                  <Link
                    href="/recipes/import"
                    className="inline-flex min-h-11 items-center font-medium text-action hover:underline lg:min-h-9"
                  >
                    Import G-code
                  </Link>
                </p>
              )}
            </Panel>
          ) : null}
          {p.type !== "part" ? (
            <Panel title="Reserved for" titleId="reserved-for" count={p.reservedFor.length} flush>
              <DataTable
                id="reserved-for-table"
                label="Reserved for"
                rows={p.reservedFor}
                rowKey={(o) => o.orderId}
                rowHref={(o) => `/orders/${o.orderId}`}
                empty="Not on any open order."
                columns={[
                  { key: "order", header: "Order", cell: (o) => `#${o.orderId}` },
                  { key: "customer", header: "Customer", cell: (o) => o.customer ?? "—" },
                  { key: "colour", header: "Colour", cell: (o) => o.colour ?? "Any" },
                  { key: "due", header: "Due", cell: (o) => shortDate(o.dueOn) },
                  { key: "reserved", header: "Reserved", numeric: true, cell: (o) => `${o.reserved} of ${o.quantity}` },
                ]}
                phoneRow={(o) => ({
                  title: `#${o.orderId}${o.customer ? ` · ${o.customer}` : ""}`,
                  subtitle:
                    [o.colour, o.dueOn ? `due ${shortDate(o.dueOn)}` : null].filter(Boolean).join(" · ") || undefined,
                  trailing: `${o.reserved} of ${o.quantity}`,
                })}
              />
            </Panel>
          ) : null}
          <Panel title="History" titleId="product-history" flush>
            <Timeline entries={activity} empty="Nothing printed, sold or changed yet." />
          </Panel>
        </div>
        <div className="flex min-w-0 flex-col gap-5">
          <Panel title="Details" titleId="product-details">
            <InlineDetails
              save={updateProductFieldAction.bind(null, id)}
              footer="Click any value to change it. A new price applies to new orders only."
              rows={[
                { field: "name", label: "Name", value: p.name, wide: true },
                { field: "variant", label: "Variant", value: p.variant ?? "" },
                {
                  field: "kind",
                  label: "Type",
                  value: p.kind,
                  options: [
                    { value: "product", label: "Product" },
                    { value: "part", label: "Part" },
                  ],
                },
                ...(p.kind === "product"
                  ? [
                      {
                        field: "salePriceUsd",
                        label: "Sale price",
                        value: p.salePriceUsd != null ? p.salePriceUsd.toFixed(2) : "",
                        prefix: "$",
                        inputMode: "decimal" as const,
                      },
                      {
                        field: "packagingItemId",
                        label: "Packaging",
                        value: p.packagingItemId != null ? String(p.packagingItemId) : "",
                        options: [
                          { value: "", label: "None" },
                          ...packaging.map((o) => ({ value: String(o.id), label: o.name })),
                        ],
                      },
                    ]
                  : []),
              ]}
            />
          </Panel>
          {p.kind === "product" ? (
            <Panel title="Parts list" titleId="parts-list">
              <PartsPanel
                productId={id}
                parts={p.parts.map((x) => ({
                  id: x.id,
                  label: x.part ? productLabel(x.part) : "Deleted part",
                  qtyPerProduct: x.qtyPerProduct,
                  onHand: x.part?.onHand ?? null,
                }))}
                partOptions={all
                  .filter((x) => x.kind === "part" && !p.parts.some((y) => y.partId === x.id))
                  .map((x) => ({ value: String(x.id), label: productLabel(x) }))}
              />
            </Panel>
          ) : null}
        </div>
      </div>
    </div>
  );
}
