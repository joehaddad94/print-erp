import { ActionForm } from "@/components/form/action-form";
import { DateField, NumberField, SelectField, TextField } from "@/components/form/fields";
import { ConfirmButton, DataTable, Panel, type Column } from "@/components/ui";
import { Link } from "@/components/ui/link";
import { formatMoney } from "@/lib/money";
import { fitPartAction, unfitPartAction } from "@/server/machines/actions";
import type { FittedPart } from "@/server/machines/parts";

const usd = (n: number | null) => (n == null ? "—" : formatMoney(n, "USD"));
const day = (d: Date) =>
  d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/**
 * Fit a machine part (Dec 30): from a machine (pick the part) or from a part (pick the machine).
 * The fixed side is a hidden field; `back` says which page to return to.
 */
export function FitPartForm({
  fixed,
  options,
  back,
}: {
  fixed: { stockItemId: number } | { machineId: number };
  options: { value: string; label: string }[];
  back: "machine" | "part";
}) {
  const pickMachine = "stockItemId" in fixed;
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Beirut" });
  return (
    <ActionForm
      action={fitPartAction}
      submitLabel="Fit part"
      submitVariant="secondary"
      defaults={{
        qty: "1",
        fittedOn: today,
        ...(options.length === 1 ? { [pickMachine ? "machineId" : "stockItemId"]: options[0]!.value } : {}),
      }}
    >
      <input type="hidden" name="back" value={back} />
      {pickMachine ? (
        <input type="hidden" name="stockItemId" value={fixed.stockItemId} />
      ) : (
        <input type="hidden" name="machineId" value={fixed.machineId} />
      )}
      <div className="grid items-start gap-3 sm:grid-cols-4 [&>*:first-child]:sm:col-span-2">
        <SelectField
          name={pickMachine ? "machineId" : "stockItemId"}
          label={pickMachine ? "Fitted to" : "Part"}
          placeholder="Choose…"
          options={options}
        />
        <NumberField name="qty" label="How many" suffix="pcs" />
        <DateField name="fittedOn" label="Date" />
      </div>
      <TextField name="note" label="Note" optional placeholder="Old one clogged" />
    </ActionForm>
  );
}

/** Parts fitted, newest first. `show` = the column that isn't the page's own subject. */
export function FittedTable({
  rows,
  show,
  owner,
  back,
}: {
  rows: FittedPart[];
  show: "machine" | "part";
  owner: boolean;
  back: string;
}) {
  const other = (r: FittedPart) =>
    show === "machine" ? (
      <Link
        href={`/machines/${r.machineId}`}
        className="inline-flex min-h-tap items-center font-medium text-action hover:underline lg:min-h-6"
      >
        {r.machine}
      </Link>
    ) : (
      <Link
        href={`/stock/${r.stockItemId}`}
        className="inline-flex min-h-tap items-center font-medium text-action hover:underline lg:min-h-6"
      >
        {r.part}
      </Link>
    );
  const undo = (r: FittedPart) =>
    owner ? (
      <ConfirmButton
        title="Undo this fitted part?"
        body={`${r.qty} × ${r.part} goes back into stock.`}
        confirmLabel="Undo"
        action={unfitPartAction.bind(null, r.id, back)}
        ariaLabel={`Undo ${r.part} fitted ${day(r.movedAt)}`}
      >
        Undo
      </ConfirmButton>
    ) : null;
  const columns: Column<FittedPart>[] = [
    { key: "date", header: "Date", cell: (r) => day(r.movedAt) },
    { key: "what", header: show === "machine" ? "Machine" : "Part", cell: other },
    { key: "qty", header: "Pieces", numeric: true, cell: (r) => r.qty },
    { key: "cost", header: "Cost", numeric: true, cell: (r) => usd(r.costUsd) },
    { key: "note", header: "Note", truncate: true, cell: (r) => r.note ?? "—" },
    ...(owner ? [{ key: "undo", header: "", cell: undo }] : []),
  ];
  return (
    <DataTable
      id={`fitted-${show}`}
      label="Parts fitted"
      columns={columns}
      rows={rows}
      rowKey={(r) => r.id}
      empty="Nothing fitted yet."
      phoneRow={(r) => ({
        title: (
          <span className="flex items-center gap-1">
            {r.qty} × {other(r)}
          </span>
        ),
        subtitle: [day(r.movedAt), r.note].filter(Boolean).join(" · "),
        trailing: (
          <span className="flex flex-col items-end gap-1">
            <span className="font-semibold tabular-nums">{usd(r.costUsd)}</span>
            {undo(r)}
          </span>
        ),
      })}
    />
  );
}

export function FittedPanel({ rows, children }: { rows: FittedPart[]; children: React.ReactNode }) {
  const total = rows.reduce((s, r) => s + (r.costUsd ?? 0), 0);
  return (
    <Panel
      title="Parts fitted"
      titleId="parts-fitted"
      count={rows.length}
      action={rows.length ? <span className="text-sm text-ink-muted tabular-nums">{usd(total)} in all</span> : null}
      flush
    >
      {children}
    </Panel>
  );
}
