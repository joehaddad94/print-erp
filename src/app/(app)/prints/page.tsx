import { Icon } from "@/components/shell/icons";
import { START_PRINT } from "@/components/shell/nav";
import {
  Badge,
  DataTable,
  EditedMarker,
  EmptyState,
  FilterBar,
  PageHeader,
  Panel,
  buttonClass,
  matches,
  type Column,
} from "@/components/ui";
import { PrinterFilter } from "@/components/printing/printer-filter";
import { Link } from "@/components/ui/link";
import { db } from "@/db";
import { formatMoney } from "@/lib/money";
import { requireUser } from "@/server/auth/session";
import { listJobs, type JobRow, type JobStatus } from "@/server/printing/service";

const STATUS: Record<JobStatus, { label: string; tone: "info" | "success" | "warning" | "danger" }> = {
  printing: { label: "Printing", tone: "info" },
  done: { label: "Done", tone: "success" },
  partial: { label: "Partial", tone: "warning" },
  failed: { label: "Failed", tone: "danger" },
};
const STATUSES = Object.keys(STATUS) as JobStatus[];

/** Prints shown at once (Dec 30): every print was sent, about 8 KB each, 12 MB for 1,505. */
const PAGE = 50;

const TZ = "Asia/Beirut";
const day = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: TZ });
const time = (d: Date) => d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: TZ });
/** "Today 10:15", "26 Nov 10:15", "26 Nov 2025" for another year. */
function when(d: Date) {
  const now = new Date();
  if (day(d) === day(now)) return `Today ${time(d)}`;
  const sameYear = day(d).slice(0, 4) === day(now).slice(0, 4);
  return (
    d.toLocaleDateString("en-GB", {
      day: "numeric",
      month: "short",
      ...(sameYear ? {} : { year: "numeric" }),
      timeZone: TZ,
    }) + (sameYear ? ` ${time(d)}` : "")
  );
}

const grams = (g: number) => `${Number(g.toFixed(g >= 100 ? 0 : 1))} g`;
const pieces = (j: JobRow) => (j.status === "printing" ? `${j.planned}` : `${j.good} of ${j.planned}`);
const cost = (j: JobRow) => (j.jobCostUsd == null ? "—" : formatMoney(j.jobCostUsd, "USD"));
const status = (j: JobRow) => <Badge tone={STATUS[j.status].tone}>{STATUS[j.status].label}</Badge>;

/** Finished prints open in Edit, or start a new print filled in from them; a running one opens Finish. */
const linkClass = "inline-flex min-h-6 min-w-6 items-center font-medium whitespace-nowrap text-action hover:underline";
const action = (j: JobRow) =>
  j.status === "printing" ? (
    <Link href={`/print/${j.id}`} className={linkClass}>
      Finish
    </Link>
  ) : (
    <span className="flex items-center gap-3">
      <Link href={`/print/${j.id}?edit=1`} aria-label={`Edit print #${j.id}`} className={linkClass}>
        Edit
      </Link>
      <Link href={`/print?again=${j.id}`} aria-label={`Print again #${j.id}`} className={linkClass}>
        Print again
      </Link>
    </span>
  );

const columns: Column<JobRow>[] = [
  {
    key: "print",
    header: "Print",
    cell: (j) => (
      <span className="flex min-w-8 items-center gap-1.5">
        #{j.id}
        <EditedMarker at={j.editedAt} compact />
      </span>
    ),
  },
  { key: "started", header: "Started", cell: (j) => when(j.startedAt) },
  { key: "what", header: "What", truncate: true, cell: (j) => j.title },
  { key: "printer", header: "Printer", lo: true, cell: (j) => j.machineName },
  { key: "pieces", header: "Pieces", numeric: true, cell: pieces },
  { key: "grams", header: "Grams", numeric: true, lo: true, cell: (j) => grams(j.grams) },
  { key: "cost", header: "Cost", numeric: true, cell: cost },
  { key: "status", header: "Status", cell: status },
  { key: "action", header: "", cell: action },
];

/** Prints: every print job, newest first, with status and printer filters and a search. */
export default async function PrintsPage({ searchParams }: PageProps<"/prints">) {
  await requireUser();
  const sp = await searchParams;
  const q = typeof sp.q === "string" ? sp.q : undefined;
  const view = typeof sp.status === "string" && sp.status in STATUS ? (sp.status as JobStatus) : undefined;
  const all = await listJobs(db());
  const printers = [...new Map(all.map((j) => [String(j.machineId), j.machineName])).entries()].sort((a, b) =>
    a[1].localeCompare(b[1]),
  );
  const printer = typeof sp.printer === "string" && printers.some(([id]) => id === sp.printer) ? sp.printer : undefined;
  const found = all.filter(
    (j) =>
      (!printer || String(j.machineId) === printer) &&
      matches(q?.replace(/^#/, ""), String(j.id), j.title, j.recipeName, j.itemsText, j.machineName, j.failureReason),
  );
  const rows = view ? found.filter((j) => j.status === view) : found;
  // Search and filters look through every print; only the first `shown` rows are sent.
  const asked = typeof sp.show === "string" ? Number(sp.show) : PAGE;
  const shown = Number.isInteger(asked) && asked > PAGE ? Math.ceil(asked / PAGE) * PAGE : PAGE;
  const more = Math.max(0, rows.length - shown);
  const moreHref = `/prints?${new URLSearchParams({
    ...(q ? { q } : {}),
    ...(view ? { status: view } : {}),
    ...(printer ? { printer } : {}),
    show: String(shown + PAGE),
  }).toString()}`;
  const title = view ? `${STATUS[view].label} prints` : "All prints";
  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Prints"
        action={
          <Link href={START_PRINT.href} className={buttonClass("primary")}>
            <Icon name="plus" size={15} />
            {START_PRINT.label}
          </Link>
        }
      />
      {typeof sp.logged === "string" && /^\d+$/.test(sp.logged) ? (
        <p role="status" className="rounded-md bg-success-bg px-3 py-2 text-sm text-success">
          Logged {sp.logged} more print{sp.logged === "1" ? "" : "s"}. Stock and costs are updated; each one can be
          edited on its own.
        </p>
      ) : null}
      {sp.deleted === "gone" ? (
        <p role="status" className="rounded-md bg-info-bg px-3 py-2 text-sm text-ink">
          That print was already deleted. Change history keeps a copy you can restore.
        </p>
      ) : null}
      {sp.deleted === "1" ? (
        <p role="status" className="rounded-md bg-success-bg px-3 py-2 text-sm text-success">
          Print deleted. Change history keeps a copy you can restore.
        </p>
      ) : null}
      {all.length === 0 ? (
        <EmptyState title="No prints yet">
          Every print you start shows up here, with what it cost and how it went.
        </EmptyState>
      ) : (
        <>
          <FilterBar
            base="/prints"
            q={q}
            param="status"
            current={view ?? ""}
            keep={{ printer }}
            label="Status"
            right={printers.length > 1 ? <PrinterFilter printers={printers} current={printer} /> : undefined}
            placeholder="Search product, recipe or #"
            options={[
              { key: "", label: "All", count: found.length },
              ...STATUSES.map((s) => ({
                key: s,
                label: STATUS[s].label,
                count: found.filter((j) => j.status === s).length,
              })),
            ]}
          />
          <Panel title={title} titleId="prints-table" count={rows.length} flush>
            <DataTable
              id="prints"
              label="Prints"
              columns={columns}
              rows={rows.slice(0, shown)}
              rowKey={(j) => j.id}
              rowHref={(j) => `/print/${j.id}`}
              empty={q ? `Nothing matches “${q}”.` : "No prints here."}
              phoneRow={(j) => ({
                title: `#${j.id} · ${j.title}`,
                badge: j.editedAt ? <EditedMarker at={j.editedAt} /> : undefined,
                subtitle: [when(j.startedAt), j.machineName, `${pieces(j)} pcs`, grams(j.grams)].join(" · "),
                trailing: (
                  <span className="flex flex-col items-end gap-1">
                    <span>{cost(j)}</span>
                    {status(j)}
                  </span>
                ),
              })}
            />
          </Panel>
          {more > 0 ? (
            <div className="flex flex-col items-center gap-1">
              <Link href={moreHref} scroll={false} className={buttonClass("secondary")}>
                Show {Math.min(PAGE, more)} more
              </Link>
              <p className="text-xs text-ink-muted">
                Showing {shown} of {rows.length}. Search finds any print.
              </p>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
