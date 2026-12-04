"use client";

import { useId } from "react";
import { Icon } from "@/components/shell/icons";
import { Button } from "@/components/ui";
import { AffixInput } from "@/components/ui/field";
import { cn } from "@/lib/cn";
import { partStart, type FilamentSplitLine } from "@/lib/filament-split";

/** A part as typed: strings, so a half-typed number survives a re-render. */
export type PartRow = { grams: string; filamentId: string; fromZ: number | null };

export type FilamentChoice = {
  id: number;
  name: string;
  material: string | null;
  onHand: number;
  costPerGramUsd?: number | null;
};

const num = (v: string) => (v.trim() === "" ? NaN : Number(v.replace(/,/g, "")));
const g1 = (n: number) => `${Number(n.toFixed(1))} g`;

/** Saved lines → rows; a part with no filament gets `fallback` (e.g. the only one of the file's material). */
export function rowsOf(lines: FilamentSplitLine[], fallback = ""): PartRow[] {
  return lines.map((l) => ({
    grams: String(Number(l.grams.toFixed(2))),
    filamentId: l.filamentId != null ? String(l.filamentId) : fallback,
    fromZ: l.fromZ ?? null,
  }));
}

/** Rows → what the server takes: filament ids as numbers, null when not chosen. */
export function linesOf(rows: PartRow[]): { grams: number; filamentId: number | null; fromZ: number | null }[] {
  return rows.map((r) => ({
    grams: num(r.grams),
    filamentId: r.filamentId ? Number(r.filamentId) : null,
    fromZ: r.fromZ,
  }));
}

/** Pure: grams per chosen filament, for the "Wood 47.2 g · Black 30.8 g" summary. */
export function totalsByFilament(rows: PartRow[], filaments: FilamentChoice[]) {
  const out: { id: string; name: string; grams: number }[] = [];
  for (const r of rows) {
    const g = num(r.grams);
    if (!r.filamentId || !(g > 0)) continue;
    const hit = out.find((o) => o.id === r.filamentId);
    if (hit) hit.grams += g;
    else
      out.push({
        id: r.filamentId,
        name: filaments.find((f) => String(f.id) === r.filamentId)?.name ?? "Filament",
        grams: g,
      });
  }
  return out;
}

/**
 * Filament per part (Joe, Dec 4): one row for each stretch of the print between colour changes,
 * in print order, with its filament and grams. Rows can be edited, added and removed.
 * Used on the recipe (saved for next time) and at Start print (this print only).
 */
export function FilamentParts({
  rows,
  onChange,
  filaments,
  error,
  legend = "Filament per colour",
  legendHidden,
  note,
}: {
  rows: PartRow[];
  onChange: (rows: PartRow[]) => void;
  filaments: FilamentChoice[];
  error?: string;
  legend?: string;
  /** When a panel heading already says it (recipe page). */
  legendHidden?: boolean;
  note?: string;
}) {
  const uid = useId();
  const total = rows.reduce((s, r) => s + (num(r.grams) || 0), 0);
  const byFilament = totalsByFilament(rows, filaments);
  const set = (i: number, patch: Partial<PartRow>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const many = rows.length > 1;

  return (
    <fieldset className="flex flex-col gap-2" aria-describedby={error ? `${uid}-error` : undefined}>
      <legend className={legendHidden ? "sr-only" : "pb-1 text-sm font-medium text-ink-soft"}>{legend}</legend>
      {note ? <p className="-mt-1 text-xs text-ink-muted">{note}</p> : null}
      <ol className="flex flex-col divide-y divide-border rounded-md border border-border">
        {rows.map((r, i) => {
          const fid = `${uid}-f${i}`;
          const gid = `${uid}-g${i}`;
          const missing = !!error && !r.filamentId;
          return (
            <li key={i} className="grid grid-part items-end gap-x-2 gap-y-1.5 p-2.5 sm:grid-part-wide">
              <p className="col-span-2 text-xs font-medium text-ink-muted sm:col-span-3">
                {many ? `Part ${i + 1} · ` : ""}
                {many ? partStart({ grams: 0, filamentId: null, fromZ: r.fromZ }, i) : "Whole plate"}
              </p>
              <div className="col-span-2 flex min-w-0 flex-col gap-1 sm:col-span-1">
                <label htmlFor={fid} className="sr-only">
                  {many ? `Filament of part ${i + 1}` : "Filament"}
                </label>
                <select
                  id={fid}
                  value={r.filamentId}
                  aria-invalid={missing || undefined}
                  onChange={(e) => set(i, { filamentId: e.target.value })}
                  className={cn("control px-3 text-ink", missing && "border-danger", !r.filamentId && "text-ink-muted")}
                >
                  <option value="">Choose filament</option>
                  {filaments.map((f) => (
                    <option key={f.id} value={f.id} disabled={f.onHand <= 0 && String(f.id) !== r.filamentId}>
                      {f.name}
                      {f.onHand > 0 ? ` · ${Math.round(f.onHand).toLocaleString("en-US")} g left` : " · out of stock"}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex min-w-0 flex-col gap-1">
                <label htmlFor={gid} className="sr-only">
                  {many ? `Grams of part ${i + 1}` : "Grams"}
                </label>
                <AffixInput
                  id={gid}
                  inputMode="decimal"
                  suffix="g"
                  value={r.grams}
                  invalid={!!error && !(num(r.grams) > 0)}
                  onChange={(e) => set(i, { grams: e.target.value })}
                  className="tabular-nums"
                />
              </div>
              <Button
                type="button"
                variant="quiet"
                aria-label={`Remove part ${i + 1}`}
                disabled={!many}
                onClick={() => onChange(rows.filter((_, j) => j !== i))}
              >
                <Icon name="close" size={15} />
              </Button>
            </li>
          );
        })}
      </ol>
      {error ? (
        <p id={`${uid}-error`} role="alert" className="text-sm font-medium text-danger">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <Button
          type="button"
          variant="ghost"
          onClick={() => onChange([...rows, { grams: "", filamentId: "", fromZ: null }])}
          className="-ml-2"
        >
          <Icon name="plus" size={15} />
          Add a colour
        </Button>
        <p className="text-sm text-ink-muted tabular-nums" aria-live="polite">
          {many && byFilament.length ? byFilament.map((b) => `${b.name} ${g1(b.grams)}`).join(" · ") + " · " : ""}
          <span className="font-medium text-ink">Total {g1(total)}</span>
        </p>
      </div>
    </fieldset>
  );
}
