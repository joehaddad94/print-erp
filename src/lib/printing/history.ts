/**
 * Pure: one line of a print's own history (audit Dec 30). The print page used to show raw
 * column names and unrounded numbers ("job cost usd 0.6152 → 0.65106667249"); it also left out
 * edits to the plate lines (good pieces, product, colour) and the filament lines (grams).
 */
export type PrintEditRow = {
  tableName: string;
  field: string;
  oldValue: unknown;
  newValue: unknown;
  /** The plate line's product or the filament line's name, for "Good pieces · Croix". */
  lineName?: string | null;
  /** Names of products by id, for a product change. */
  productNames?: Record<number, string>;
  /** Names of filaments by id, for a filament change. */
  filamentNames?: Record<number, string>;
};

/** Worked out from the other fields on every save: shown through the job cost instead. */
const DERIVED = new Set([
  "cost_share_usd",
  "grams_share",
  "unit_cost_usd",
  "waste_cost_usd",
  "grams_source",
  "cost_per_gram_usd",
]);

const LABELS: Record<string, string> = {
  hours: "Print time",
  hours_source: "Print time from",
  stopped_at_pct: "How far it got",
  power_cut: "Power cut",
  failure_reason: "What went wrong",
  job_cost_usd: "Job cost",
  qty_good: "Good pieces",
  product_id: "Product",
  filament_id: "Filament",
  color: "Colour",
  grams_used: "Filament used",
  weighed_grams: "Weighed",
};

const HOURS_SOURCE: Record<string, string> = {
  gcode_estimate: "G-code estimate",
  confirmed: "Same as G-code",
  entered: "Entered by you",
};

const round = (n: number, dp = 2) => String(Number(n.toFixed(dp)));

function value(
  field: string,
  v: unknown,
  productNames: Record<number, string> = {},
  filamentNames: Record<number, string> = {},
): string {
  if (v == null || v === "") return "—";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  const n =
    typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" && !isNaN(Number(v)) ? Number(v) : null;
  if (field === "product_id" && n != null) return productNames[n] ?? `#${n}`;
  if (field === "filament_id" && n != null) return filamentNames[n] ?? `#${n}`;
  if (field === "hours_source") return HOURS_SOURCE[String(v)] ?? String(v);
  if (n == null) return String(v);
  if (field === "job_cost_usd") return `$${n.toFixed(2)}`;
  if (field === "hours") return `${round(n)} h`;
  if (field === "stopped_at_pct") return `${round(n, 1)}%`;
  if (field === "grams_used" || field === "weighed_grams") return `${round(n, 1)} g`;
  return round(n);
}

/** Null when the row isn't worth a line on the print page (derived numbers, deletes of lines). */
export function describePrintEdit(r: PrintEditRow): { label: string; from: string; to: string } | null {
  if (DERIVED.has(r.field) || r.field === "deleted_at" || r.field === "*") return null;
  const base = LABELS[r.field] ?? r.field.charAt(0).toUpperCase() + r.field.slice(1).replace(/_/g, " ");
  const label = r.lineName && r.tableName !== "print_jobs" ? `${base} · ${r.lineName}` : base;
  const from = value(r.field, r.oldValue, r.productNames, r.filamentNames);
  const to = value(r.field, r.newValue, r.productNames, r.filamentNames);
  if (from === to) return null;
  return { label, from, to };
}
