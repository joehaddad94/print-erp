"use client";

import { useState } from "react";
import { ActionForm } from "@/components/form/action-form";
import { DateField, NumberField } from "@/components/form/fields";
import { ColourField } from "@/components/form/colour-field";
import { Badge, Callout, Card, DataTable, KeyValues, Panel } from "@/components/ui";
import { SearchPicker } from "@/components/ui/search-picker";
import { formatMoney } from "@/lib/money";
import { assembleAction } from "@/server/assembly/actions";

type Part = {
  id: number;
  partId: number;
  name: string;
  qtyPerProduct: number;
  onHand: number;
  avgCostUsd: number | null;
  /** Its stock per colour (Dec 28); null = no colour. */
  colours: { colour: string | null; onHand: number }[];
};

/** Same rule as the server: the product's colour if the part has it, else no colour, else the most. */
function autoPartColour(part: Part, colour: string): string {
  const have = part.colours.filter((c) => c.onHand > 0);
  const c = colour.trim().toLowerCase();
  const same = c ? have.find((x) => x.colour?.toLowerCase() === c) : undefined;
  if (same) return same.colour!;
  if (have.some((x) => x.colour == null)) return "";
  return [...have].sort((a, b) => b.onHand - a.onHand)[0]?.colour ?? "";
}
export type AssembleProduct = { id: number; label: string; onHand: number; parts: Part[] };

const usd = (n: number) => formatMoney(n, "USD");
const qty = (n: number) => String(Number(n.toFixed(3)));

/**
 * Assemble (prototype /assemble, D19, D36): pick a product with a parts list, say how many you made;
 * the parts needed, what is short, and the cost show as you type. Short parts warn but never block.
 */
export function AssembleForm({
  products,
  today,
  initialId,
  colours,
}: {
  products: AssembleProduct[];
  today: string;
  initialId?: string;
  /** Filament colours, offered for the colour of what was made. */
  colours: string[];
}) {
  const [colour, setColour] = useState("");
  /** Colour of each part used, by part id, when changed here. */
  const [partColours, setPartColours] = useState<Record<number, string>>({});
  const [productId, setProductId] = useState<string | null>(
    initialId ?? (products.length === 1 ? String(products[0]!.id) : null),
  );
  const [count, setCount] = useState("1");
  const p = products.find((x) => String(x.id) === productId);
  const n = Math.max(0, Math.round(Number(count) || 0));
  const rows = (p?.parts ?? []).map((x) => {
    const used = partColours[x.partId] ?? autoPartColour(x, colour);
    const many = x.colours.length > 1;
    // With colours, what's short is counted in the colour it takes from.
    const have = many ? (x.colours.find((c) => (c.colour ?? "") === used)?.onHand ?? 0) : x.onHand;
    return {
      ...x,
      used,
      many,
      onHand: have,
      needed: x.qtyPerProduct * n,
      short: Math.max(0, x.qtyPerProduct * n - have),
    };
  });
  const short = rows.filter((x) => x.short > 0);
  const costKnown = rows.length > 0 && rows.every((x) => x.avgCostUsd != null);
  const costEach = costKnown ? rows.reduce((s, x) => s + x.qtyPerProduct * x.avgCostUsd!, 0) : null;

  return (
    <div className="grid items-start gap-5 lg:grid-aside">
      <ActionForm
        action={assembleAction}
        submitLabel="Save assembly"
        cancelHref="/products"
        defaults={{ assembledOn: today, qty: "1" }}
        className="flex min-w-0 flex-col gap-5"
      >
        <Card className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <SearchPicker
              name="productId"
              label="Product"
              placeholder="Search products with a parts list"
              value={productId ?? ""}
              onChange={setProductId}
              items={products.map((x) => ({
                id: String(x.id),
                label: x.label,
                sub: `Assembled · ${x.parts.map((y) => `${qty(y.qtyPerProduct)} ${y.name}`).join(" + ")} · ${x.onHand} in stock`,
              }))}
            />
            <p className="text-xs text-ink-muted">Only products with a parts list appear here.</p>
          </div>
          <div
            className="grid gap-3 sm:grid-cols-2"
            onChange={(e) => {
              const t = e.target as HTMLInputElement;
              if (t.name === "qty") setCount(t.value);
            }}
          >
            <NumberField name="qty" label="How many made" />
            <DateField name="assembledOn" label="Date" />
          </div>
          <ColourField
            name="colour"
            label="Colour"
            placeholder="No colour"
            value={colour}
            onChange={setColour}
            suggestions={[...(p?.parts.flatMap((x) => x.colours.map((c) => c.colour ?? "")) ?? []), ...colours]}
            hint="What you made goes to stock in this colour. Parts are taken in the same colour when there are some."
          />
          {rows
            .filter((x) => x.many)
            .map((x) => (
              <input key={x.partId} type="hidden" name={`partColour-${x.partId}`} value={x.used} />
            ))}
          <NumberField
            name="assemblyMinutesPerUnit"
            label="Your minutes each"
            suffix="min"
            optional
            hint="Used for profit per hour, not for cost."
          />
        </Card>
        {p ? (
          <Panel title="Parts used" titleId="parts-used" count={rows.length} flush>
            <DataTable
              id="parts-used-table"
              label="Parts needed"
              rows={rows}
              rowKey={(x) => x.id}
              columns={[
                {
                  key: "part",
                  header: "Part",
                  cell: (x) =>
                    x.many ? (
                      <span className="flex flex-col gap-1">
                        {x.name}
                        <select
                          aria-label={`Colour of ${x.name} used`}
                          value={x.used}
                          onChange={(e) => setPartColours((s) => ({ ...s, [x.partId]: e.target.value }))}
                          className="control w-full max-w-56 pr-8 text-sm"
                        >
                          {x.colours.map((c) => (
                            <option key={c.colour ?? ""} value={c.colour ?? ""}>
                              {`${c.colour ?? "No colour"} · ${c.onHand}`}
                            </option>
                          ))}
                        </select>
                      </span>
                    ) : (
                      x.name
                    ),
                },
                { key: "needed", header: "Needed", numeric: true, cell: (x) => qty(x.needed) },
                { key: "stock", header: "In stock", numeric: true, cell: (x) => qty(x.onHand) },
                {
                  key: "cost",
                  header: "Cost each",
                  numeric: true,
                  cell: (x) => (x.avgCostUsd == null ? "—" : usd(x.avgCostUsd)),
                },
                {
                  key: "state",
                  header: "",
                  cell: (x) =>
                    x.short > 0 ? (
                      <Badge tone="warning">Short {qty(x.short)}</Badge>
                    ) : (
                      <Badge tone="success">Enough</Badge>
                    ),
                },
              ]}
              phoneRow={(x) => ({
                title: x.many ? `${x.name} · ${x.used || "No colour"}` : x.name,
                subtitle: `need ${qty(x.needed)} · have ${qty(x.onHand)}`,
                trailing:
                  x.short > 0 ? (
                    <Badge tone="warning">Short {qty(x.short)}</Badge>
                  ) : (
                    <Badge tone="success">Enough</Badge>
                  ),
              })}
            />
          </Panel>
        ) : null}
        {short.length ? (
          <Callout
            tone="warning"
            title={`${short.map((x) => x.name).join(", ")} ${short.length === 1 ? "is" : "are"} short.`}
          >
            You can still save. {short.length === 1 ? `${short[0]!.name} stock goes` : "Their stock goes"} below zero
            and shows red until you print more or count it.
          </Callout>
        ) : null}
      </ActionForm>
      <div className="hidden lg:sticky lg:top-4 lg:block">
        <Panel title="Result" titleId="assemble-result">
          {p && n > 0 ? (
            <>
              <KeyValues
                items={[
                  ["Adds to stock", `${n} ${p.label}${colour.trim() ? ` · ${colour.trim()}` : ""}`],
                  ["Parts cost each", costEach != null ? usd(costEach) : "—"],
                  ["Takes from stock", rows.map((x) => `${qty(x.needed)} ${x.name}`).join(", ")],
                ]}
              />
              <p className="pt-2 text-xs text-ink-muted">
                Each one costs what its parts cost. Packaging is added when it sells.
              </p>
            </>
          ) : (
            <p className="text-sm text-ink-muted">Pick a product and how many you made.</p>
          )}
        </Panel>
      </div>
    </div>
  );
}
