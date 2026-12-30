"use client";

import { useState } from "react";
import { ActionForm, useFormFieldErrors } from "@/components/form/action-form";
import {
  CurrencyFields,
  DateField,
  NumberField,
  SegmentedField,
  SelectField,
  TextField,
  TextareaField,
} from "@/components/form/fields";
import { Icon } from "@/components/shell/icons";
import { Button, Card, KeyValues, Panel } from "@/components/ui";
import { Link } from "@/components/ui/link";
import { SearchPicker } from "@/components/ui/search-picker";
import { formatMoney } from "@/lib/money";
import type { FormState } from "@/server/form";
import { PAID_WITH } from "./paid-with";
import { SupplierPicker } from "./supplier-picker";

export type StockOption = {
  id: number;
  name: string;
  type: string;
  onHand: number;
  avgCostUsd: number | null;
};

const usd = (n: number) => formatMoney(n, "USD");
const num = (s: string | undefined) => {
  const n = Number((s ?? "").replace(/,/g, ""));
  return s?.trim() && Number.isFinite(n) ? n : NaN;
};
const qtyText = (n: number, filament: boolean) => `${Math.round(n).toLocaleString("en-US")} ${filament ? "g" : "pcs"}`;

/** A stock item's purchase category and its group in the picker (Dec 30: machine parts). */
const CATEGORY_OF: Record<string, string> = {
  filament: "filament",
  consumable: "packaging",
  machine_part: "machine_part",
  other: "other_stock",
};
const GROUP_OF: Record<string, string> = {
  filament: "Filament",
  consumable: "Packaging",
  machine_part: "Machine parts",
  other: "Other stock",
};

/** One item on the invoice, as the form tracks it. Field names carry its key: `grams.2`. */
type LineState = { key: number; itemId: string | null; creating: boolean; newType: string };

/**
 * Add purchase = one invoice (Joe, Dec 4): who you bought from and how you paid once, then every
 * item on it, each picked from stock (or "+ New stock item") with its quantity and line total.
 * The right panel shows what the save does to stock and the invoice total.
 * `addTo` = adding items to an invoice already saved: its supplier, date and payment are kept.
 * Machines are bought from Machines, not here.
 */
export function PurchaseForm({
  action,
  defaults,
  stock,
  suppliers,
  brands,
  lbpRate,
  addTo,
  cancelHref = "/purchases",
}: {
  action: (prev: FormState, fd: FormData) => Promise<FormState>;
  defaults: Record<string, string>;
  stock: StockOption[];
  suppliers: { value: string; label: string }[];
  brands: string[];
  lbpRate?: string;
  addTo?: { label: string; currency: "USD" | "LBP"; rateToUsd: number };
  cancelHref?: string;
}) {
  const preset = defaults.filamentId || defaults.packagingId || "";
  const [lines, setLines] = useState<LineState[]>([
    {
      key: 0,
      itemId: preset || null,
      creating: false,
      newType:
        defaults.category === "packaging" || defaults.category === "machine_part" || defaults.category === "other_stock"
          ? defaults.category
          : "filament",
    },
  ]);
  const [vals, setVals] = useState<Record<string, string>>({ currency: addTo?.currency ?? defaults.currency ?? "USD" });
  const update = (key: number, patch: Partial<LineState>) =>
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const add = () =>
    setLines((ls) => [
      ...ls,
      { key: Math.max(...ls.map((l) => l.key)) + 1, itemId: null, creating: false, newType: "filament" },
    ]);
  const remove = (key: number) => setLines((ls) => ls.filter((l) => l.key !== key));

  const currency = addTo?.currency ?? vals.currency ?? "USD";
  const rate = addTo ? 1 / addTo.rateToUsd : currency === "LBP" ? num(vals.lbpRate || lbpRate) : 1;
  const toUsd = (amount: number) => (currency === "LBP" ? amount / rate : amount);
  const effects = lines.map((l) => lineEffect(l, vals, stock, toUsd));
  const total = effects.reduce((s, e) => s + (Number.isFinite(e.amount) ? e.amount : 0), 0);
  const ready = effects.filter((e) => e.name);

  return (
    <ActionForm
      action={action}
      defaults={defaults}
      submitLabel={addTo ? (lines.length === 1 ? "Add item" : `Add ${lines.length} items`) : "Save purchase"}
      cancelHref={cancelHref}
      onFieldInput={(n, v) => setVals((s) => ({ ...s, [n]: v }))}
      aside={
        <Panel title="What this does" titleId="purchase-effect">
          {ready.length ? (
            <div className="flex flex-col gap-3">
              {ready.map((e) => (
                <KeyValues
                  key={e.key}
                  items={[
                    ["Adds to stock", e.qty > 0 ? `${qtyText(e.qty, e.filament)} ${e.name}` : e.name],
                    [e.filament ? "Price per kg" : "Price each", Number.isFinite(e.unitUsd) ? e.per(e.unitUsd) : "—"],
                    ["Average after", Number.isFinite(e.avgAfter) ? e.per(e.avgAfter) : "—"],
                  ]}
                />
              ))}
              <div className="flex items-baseline justify-between border-t border-border pt-2 text-md font-semibold">
                <span>{addTo ? "Adds to the invoice" : "Invoice total"}</span>
                <span className="tabular-nums">{total > 0 ? formatMoney(total, currency as "USD" | "LBP") : "—"}</span>
              </div>
            </div>
          ) : (
            <p className="text-sm text-ink-muted">Pick what you bought and type the quantity and line total.</p>
          )}
          <p className="pt-2 text-xs text-ink-muted">
            Prints use the average price per gram. A purchase is not a running expense.
          </p>
        </Panel>
      }
    >
      <input type="hidden" name="lines" value={lines.map((l) => l.key).join(",")} />
      {addTo ? (
        <>
          <p className="text-sm text-ink-muted">
            Added to <span className="font-medium text-ink">{addTo.label}</span>, with its supplier, date and payment.
          </p>
          {/* The line rules need a date and currency; the invoice's own are used on save. */}
          <input type="hidden" name="spentOn" value={defaults.spentOn} />
          <input type="hidden" name="currency" value={addTo.currency} />
          <input type="hidden" name="lbpRate" value={addTo.currency === "LBP" ? String(rate) : ""} />
        </>
      ) : (
        <Card className="flex flex-col gap-4">
          <h2 className="text-xs font-semibold tracking-wider text-ink-muted uppercase">Invoice</h2>
          <div className="grid items-start gap-3 sm:grid-cols-2">
            <SupplierPicker suppliers={suppliers} />
            <DateField name="spentOn" label="Date" />
          </div>
          <div className="grid items-start gap-3 sm:grid-cols-2">
            <SelectField name="paymentMethod" label="Paid with" options={PAID_WITH} />
            <TextField name="reference" label="Invoice no." optional placeholder="INV-0421" autoComplete="off" />
          </div>
          <CurrencyFields lbpRateDefault={lbpRate} />
        </Card>
      )}

      {lines.map((l, i) => (
        <LineCard
          key={l.key}
          line={l}
          index={i}
          count={lines.length}
          stock={stock}
          currency={currency}
          onChange={(patch) => update(l.key, patch)}
          onRemove={() => remove(l.key)}
        />
      ))}
      <Button variant="secondary" className="self-start" onClick={add}>
        <Icon name="plus" size={15} />
        Add another item
      </Button>
      <datalist id="filament-brands">
        {brands.map((b) => (
          <option key={b} value={b} />
        ))}
      </datalist>

      {addTo ? null : (
        <Card className="flex flex-col gap-4">
          <TextareaField name="notes" label="Notes" optional placeholder="Anything to remember about this purchase" />
          <details className="group">
            <summary className="flex min-h-control cursor-pointer list-none items-center gap-1.5 text-sm font-medium text-action">
              <Icon name="chevron" size={14} className="transition-transform group-open:rotate-90" />
              Bought a new printer instead?
            </summary>
            <p className="pt-1 text-sm text-ink-muted">
              Machines are not stock.{" "}
              <Link
                href="/machines/new"
                className="inline-flex min-h-tap items-center font-medium text-action underline lg:min-h-6"
              >
                Add it under Machines
              </Link>{" "}
              with its price, and the purchase is recorded there.
            </p>
          </details>
        </Card>
      )}
    </ActionForm>
  );
}

function lineEffect(l: LineState, vals: Record<string, string>, stock: StockOption[], toUsd: (n: number) => number) {
  const k = l.key;
  const item = stock.find((s) => String(s.id) === l.itemId);
  const filament = l.creating ? l.newType === "filament" : item ? item.type === "filament" : true;
  const qty = num(filament ? vals[`grams.${k}`] : vals[`pieces.${k}`]);
  const amount = num(vals[`amount.${k}`]);
  const totalUsd = toUsd(amount);
  const unitUsd = qty > 0 && totalUsd > 0 ? totalUsd / qty : NaN;
  const name = l.creating
    ? filament
      ? [vals[`newMaterial.${k}`], vals[`newColor.${k}`]].filter(Boolean).join(" ") || "New filament"
      : vals[`newPackagingName.${k}`] || "New item"
    : (item?.name ?? "");
  const onHand = l.creating ? 0 : (item?.onHand ?? 0);
  const avgBefore = l.creating ? null : (item?.avgCostUsd ?? null);
  const avgAfter =
    Number.isFinite(unitUsd) && qty > 0
      ? onHand > 0 && avgBefore != null
        ? (onHand * avgBefore + totalUsd) / (onHand + qty)
        : unitUsd
      : NaN;
  const per = (u: number) => (filament ? `${usd(u * 1000)}/kg` : `${usd(u)} each`);
  return { key: k, name, filament, qty, amount, unitUsd, avgAfter, per };
}

function LineCard({
  line,
  index,
  count,
  stock,
  currency,
  onChange,
  onRemove,
}: {
  line: LineState;
  index: number;
  count: number;
  stock: StockOption[];
  currency: string;
  onChange: (patch: Partial<LineState>) => void;
  onRemove: () => void;
}) {
  const errors = useFormFieldErrors();
  const k = line.key;
  const item = stock.find((s) => String(s.id) === line.itemId);
  const filament = line.creating ? line.newType === "filament" : item ? item.type === "filament" : true;
  const category = line.creating ? line.newType : item ? CATEGORY_OF[item.type] : "";
  const n = (field: string) => `${field}.${k}`;
  return (
    <Card className="flex flex-col gap-4" role="group" aria-label={`Item ${index + 1}`}>
      <div className="flex min-h-control items-center justify-between gap-3">
        <h2 className="text-xs font-semibold tracking-wider text-ink-muted uppercase">
          {count > 1 ? `Item ${index + 1}` : "What you bought"}
        </h2>
        {count > 1 ? (
          <Button variant="quiet" onClick={onRemove} aria-label={`Remove item ${index + 1}`}>
            <Icon name="close" size={14} />
            Remove
          </Button>
        ) : null}
      </div>
      <input type="hidden" name={n("category")} value={category} />
      {line.creating ? (
        <>
          <SegmentedField
            name={n("newType")}
            label="New stock item"
            options={[
              { value: "filament", label: "Filament" },
              { value: "packaging", label: "Packaging" },
              { value: "machine_part", label: "Machine part" },
              { value: "other_stock", label: "Other stock" },
            ]}
            onValueChange={(v) => onChange({ newType: v })}
          />
          {line.newType === "filament" ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <TextField name={n("newMaterial")} label="Material" placeholder="PLA" />
              <TextField name={n("newColor")} label="Colour" placeholder="Black" />
              <NumberField
                name={n("emptySpoolWeightG")}
                label="Empty spool"
                optional
                suffix="g"
                hint="For weigh-ins."
              />
            </div>
          ) : (
            <TextField
              name={n("newPackagingName")}
              label="New item name"
              placeholder={
                line.newType === "machine_part"
                  ? "Nozzle 0.4 mm"
                  : line.newType === "other_stock"
                    ? "Magnets 6 × 3 mm"
                    : "Small box"
              }
            />
          )}
          <Button variant="quiet" className="self-start" onClick={() => onChange({ creating: false })}>
            Pick from the list instead
          </Button>
        </>
      ) : (
        <SearchPicker
          name={n(filament ? "filamentId" : "packagingId")}
          label="What did you buy?"
          placeholder="Search filament, packaging, parts or other stock"
          value={line.itemId}
          onChange={(id) => onChange({ itemId: id })}
          error={errors[n("filamentId")] ?? errors[n("packagingId")] ?? errors[n("category")]}
          hint="Pick an existing stock item. Not in the list? Choose “+ New stock item” at the bottom."
          items={stock.map((s) => ({
            id: String(s.id),
            label: s.name,
            group: GROUP_OF[s.type] ?? "Packaging",
            sub: [
              qtyText(s.onHand, s.type === "filament"),
              s.avgCostUsd != null
                ? s.type === "filament"
                  ? `${usd(s.avgCostUsd * 1000)}/kg`
                  : `${usd(s.avgCostUsd)} each`
                : null,
            ]
              .filter(Boolean)
              .join(" · "),
          }))}
          empty="Nothing matches."
          createLabel="New stock item"
          onCreate={() => onChange({ itemId: null, creating: true })}
        />
      )}
      <div className="grid items-start gap-3 sm:grid-cols-2">
        {filament ? (
          <NumberField name={n("grams")} label="Quantity" suffix="g" hint="A 1 kg spool is 1000 g." />
        ) : (
          <NumberField name={n("pieces")} label="Quantity" suffix="pcs" />
        )}
        <NumberField
          name={n("amount")}
          label="Line total"
          prefix={currency === "LBP" ? "LBP" : "$"}
          hint="What this item cost on the invoice."
        />
        {filament ? (
          <TextField
            name={n("brand")}
            label="Brand"
            optional
            placeholder="eSun"
            list="filament-brands"
            autoComplete="off"
          />
        ) : null}
      </div>
    </Card>
  );
}
