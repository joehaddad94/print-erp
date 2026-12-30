import { notFound } from "next/navigation";
import { FinishForm, type FinishDefaults } from "@/components/printing/finish-form";
import { Badge, Callout, ConfirmButton, PageHeader, Panel, Timeline, buttonClass } from "@/components/ui";
import { Icon } from "@/components/shell/icons";
import { Link } from "@/components/ui/link";
import { computeFinish } from "@/server/printing/compute";
import { db } from "@/db";
import { formatMoney } from "@/lib/money";
import { isOwner, requireUser } from "@/server/auth/session";
import { printHistory } from "@/server/printing/history";
import { deletePrintAction, editPrintAction, finishPrintAction, logAgainAction } from "@/server/printing/actions";
import { LogAgainButton } from "@/components/printing/log-again";
import {
  filamentChoices,
  getJob,
  jobColourChoices,
  jobForFinish,
  jobStatus,
  platesLeft,
  printStockImpact,
} from "@/server/printing/service";
import { listProducts, productLabel } from "@/server/products/service";

const s = (v: number | null | undefined) => (v == null ? "" : String(Number(v.toFixed(3))));

const TZ = "Asia/Beirut";
const time = (d: Date) => d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: TZ });
const day = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: TZ });
/** "today 10:15", "26 Nov 10:15". */
const when = (d: Date) =>
  day(d) === day(new Date())
    ? `today ${time(d)}`
    : `${d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: TZ })} ${time(d)}`;

/** Print (prototype /print/91 Finish print, /print/88 a finished print with Edit). */
export default async function PrintJobPage({ params, searchParams }: PageProps<"/print/[id]">) {
  // Staff can finish and edit prints; only the owner deletes or logs one again (Joe, Dec 30).
  const owner = isOwner(await requireUser());
  const editing = (await searchParams).edit === "1";
  const id = Number((await params).id);
  const job = Number.isInteger(id) ? await getJob(db(), id) : null;
  if (!job) notFound();
  const finished = job.finishedAt != null;
  const estimateHours = job.estimatedSeconds != null ? job.estimatedSeconds / 3600 : null;
  const items = job.items.map((i) => ({
    id: i.line.id,
    name: productLabel({ name: i.productName, variant: i.productVariant }),
    qtyPlanned: i.line.qtyPlanned,
    kind: i.productKind,
    gramsPerPiece: i.line.gramsPerPiece,
    productId: i.line.productId,
    colour: i.line.color,
  }));
  const forFinish = jobForFinish(job);
  const filaments = job.filaments.map((f) => ({
    id: f.line.id,
    name: f.name,
    fileGrams: forFinish.filaments.find((x) => x.id === f.line.id)?.plannedGrams ?? null,
    filamentId: f.line.filamentId,
  }));
  const defaults: FinishDefaults = finished
    ? {
        hours: s(job.hours),
        hoursSource: job.hoursSource ?? "entered",
        stoppedAtPct: s(job.stoppedAtPct),
        good: Object.fromEntries(job.items.map((i) => [i.line.id, s(i.line.qtyGood)])),
        weighed: Object.fromEntries(job.filaments.map((f) => [f.line.id, s(f.line.weighedGrams)])),
        powerCut: job.powerCut,
        failureReason: job.failureReason ?? "",
      }
    : {
        hours: s(estimateHours),
        hoursSource: "gcode_estimate",
        stoppedAtPct: "100",
        good: {},
        weighed: {},
        powerCut: false,
        failureReason: "",
      };
  const [history, impact, productList, colourChoices, filamentList] = await Promise.all([
    finished ? printHistory(db(), job) : [],
    finished ? printStockImpact(db(), id) : [],
    finished && editing ? listProducts(db()) : null,
    jobColourChoices(db(), job),
    finished && editing ? filamentChoices(db()) : null,
  ]);
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const del = !owner ? null : (
    <ConfirmButton
      variant="quiet"
      className="text-danger hover:text-danger"
      title={`Delete print #${id}?`}
      body={
        finished ? (
          <div className="flex flex-col gap-2">
            <p>
              Use this for a print logged by mistake. Its filament goes back to stock
              {impact.length
                ? ` and its ${impact.map((x) => `${plural(x.added, "piece")} of ${x.name}`).join(", ")} come out of stock`
                : ""}
              . Change history keeps a copy you can restore.
            </p>
            {impact
              .filter((x) => x.gone > 0)
              .map((x) => (
                <p key={x.productId} className="font-medium text-danger">
                  {plural(x.gone, "piece")} of {x.name} already sold or used: its stock will show {x.onHand - x.added}.
                </p>
              ))}
            {impact
              .filter((x) => x.reserved > Math.max(0, x.onHand - x.added))
              .map((x) => (
                <p key={`r-${x.productId}`}>
                  Orders waiting on {x.name} lose{" "}
                  {plural(Math.ceil(x.reserved - Math.max(0, x.onHand - x.added)), "reserved piece")} and show
                  &ldquo;need to print&rdquo; again.
                </p>
              ))}
          </div>
        ) : (
          "The print is cancelled: nothing went to stock and no filament was used yet. Change history keeps a copy you can restore."
        )
      }
      confirmLabel="Delete print"
      action={deletePrintAction.bind(null, id)}
    >
      <Icon name="close" size={15} />
      Delete
    </ConfirmButton>
  );
  const left = platesLeft(job);
  const estimated = job.filaments.some((f) => f.line.gramsSource !== "weighed");
  const form = (
    <FinishForm
      action={(finished ? editPrintAction : finishPrintAction).bind(null, id)}
      job={forFinish}
      estimateHours={estimateHours}
      items={items.map((row) => {
        const it = { ...row, colourChoices: colourChoices[row.productId] ?? [] };
        const x = impact.find((m) => m.productId === it.productId);
        return x && x.gone > 0
          ? {
              ...it,
              moveNote: `${plural(x.gone, "piece")} of ${x.name} already sold or used. Picking another product leaves its stock at ${x.onHand - x.added}.`,
            }
          : it;
      })}
      filaments={filaments}
      defaults={defaults}
      submitLabel={finished ? "Save changes" : "Finish print"}
      platesLeft={finished ? 0 : left}
      filamentChoices={filamentList?.map((c) => ({ id: c.id, name: c.name }))}
      cancelHref={finished ? `/print/${id}` : "/"}
      products={
        productList
          ? [
              ...productList.map((p) => ({ id: p.id, name: productLabel(p) })),
              // A line whose product was deleted keeps it as its choice, so saving never moves it by accident.
              ...items
                .filter(
                  (it, k, all) =>
                    !productList.some((p) => p.id === it.productId) &&
                    all.findIndex((x) => x.productId === it.productId) === k,
                )
                .map((it) => ({ id: it.productId, name: `${it.name} (deleted)` })),
            ]
          : undefined
      }
    />
  );
  const recipe = `${job.recipe.name} · v${job.recipe.version}`;
  if (!finished)
    return (
      <div className="flex flex-col gap-5">
        <PageHeader
          back={{ href: "/prints", label: "Prints" }}
          title="Finish print"
          badges={<Badge tone="info">Printing now</Badge>}
          description={`${recipe} · ${job.machine.name} · started ${when(job.startedAt)}`}
          action={del}
        />
        {form}
      </div>
    );

  const good = job.items.reduce((n, i) => n + (i.line.qtyGood ?? 0), 0);
  const planned = job.items.reduce((n, i) => n + i.line.qtyPlanned, 0);
  const pct = Number(job.stoppedAtPct ?? 100);
  const cost = computeFinish(forFinish, {
    hours: job.hours ?? 0,
    stoppedAtPct: pct,
    good: Object.fromEntries(job.items.map((i) => [i.line.id, i.line.qtyGood ?? 0])),
    weighed: Object.fromEntries(job.filaments.map((f) => [f.line.id, f.line.weighedGrams])),
  });
  /** "Croix · Black": the product and the colour its pieces went to stock in (Dec 28). */
  const pieceName = (i: { productName: string; productVariant: string | null; line: { color: string | null } }) => {
    const name = productLabel({ name: i.productName, variant: i.productVariant });
    return i.line.color ? `${name} · ${i.line.color}` : name;
  };
  const usd = (n: number) => formatMoney(n, "USD");
  const usedGrams = job.filaments.reduce((g, f) => g + Number(f.line.gramsUsed), 0);
  const charged = cost.complete ? cost.items.reduce((sum, it) => sum + (it.unitCost ?? 0) * it.good, 0) : null;
  const allowance = cost.complete && charged != null ? Math.max(0, charged - cost.total + cost.wasteTotal) : null;
  const perPiece = cost.complete && good > 0 ? charged! / good : null;
  const title = job.items.length === 1 ? `${pieceName(job.items[0]!)} ×${good}` : `${job.recipe.name} ×${good}`;
  // Same status as the Prints list (audit Dec 30: a failed print only said "×0" here).
  const status = jobStatus({ finishedAt: job.finishedAt, planned, good, stoppedAtPct: pct });
  const timeline = [
    { id: "finished", at: job.finishedAt!, text: "Finished" },
    ...history.map((e) => ({
      id: `e-${e.id}`,
      at: e.at,
      text: (
        <>
          Edited: {e.label} <span className="text-ink-muted line-through">{e.from}</span> →{" "}
          <span className="text-action">{e.to}</span>
          {e.by ? <span className="text-ink-muted"> · by {e.by}</span> : null}
        </>
      ),
    })),
  ].sort((a, b) => a.at.getTime() - b.at.getTime());
  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        back={{ href: "/prints", label: "Prints" }}
        title={title}
        badges={
          <>
            {status === "failed" ? (
              <Badge tone="danger">Failed</Badge>
            ) : status === "partial" ? (
              <Badge tone="warning">Partial</Badge>
            ) : (
              <Badge tone="success">Finished</Badge>
            )}
            {pct < 100 ? <Badge tone="warning">Stopped at {pct}%</Badge> : null}
            {estimated ? <Badge tone="estimated">Estimated grams</Badge> : <Badge tone="success">Weighed</Badge>}
          </>
        }
        description={`${recipe} · ${job.machine.name} · ${when(job.startedAt)} → ${day(job.finishedAt!) === day(job.startedAt) ? time(job.finishedAt!) : when(job.finishedAt!)}`}
        action={
          editing ? undefined : (
            <div className="flex flex-wrap gap-2">
              {del}
              <Link href={`/print/${id}?edit=1`} className={buttonClass("secondary")}>
                <Icon name="edit" size={15} />
                Edit
              </Link>
              {owner ? (
                <LogAgainButton
                  jobId={id}
                  pieces={
                    job.items
                      .filter((i) => (i.line.qtyGood ?? 0) > 0)
                      .map((i) => `${i.line.qtyGood} × ${pieceName(i)}`)
                      .join(", ") || "nothing"
                  }
                  action={logAgainAction.bind(null, id)}
                />
              ) : null}
              <Link href={`/print?again=${id}`} className={buttonClass("primary")}>
                <Icon name="plus" size={15} />
                Print again
              </Link>
            </div>
          )
        }
      />
      {left > 0 && !editing ? (
        <Callout tone="info" title={`${left} more plate${left === 1 ? "" : "s"} planned`}>
          <Link className="inline-flex min-h-control items-center font-semibold underline" href={`/print?again=${id}`}>
            Start the next plate
          </Link>
        </Callout>
      ) : null}
      {editing ? (
        form
      ) : (
        <div className="grid items-start gap-5 lg:grid-detail">
          <div className="flex min-w-0 flex-col gap-5">
            <Panel title="Result" titleId="print-result">
              <dl className="flex flex-col divide-y divide-border text-md">
                <Fact label="Good pieces" value={`${good} of ${planned}`} />
                <Fact label="Print time" value={`${Number((job.hours ?? 0).toFixed(2))} h`} />
                <Fact
                  label="Filament"
                  value={job.filaments
                    .map(
                      (f) =>
                        `${f.name} · ${Number(Number(f.line.gramsUsed).toFixed(1))} g${f.line.weighedGrams != null ? " weighed" : ""}`,
                    )
                    .join(", ")}
                />
                <Fact
                  label="Added to stock"
                  value={
                    job.items
                      .filter((i) => (i.line.qtyGood ?? 0) > 0)
                      .map((i) => `${i.line.qtyGood} × ${pieceName(i)}`)
                      .join(", ") || "Nothing"
                  }
                />
                {job.failureReason ? <Fact label="What went wrong" value={job.failureReason} /> : null}
              </dl>
            </Panel>
            <Panel title="History" titleId="print-history" flush>
              <Timeline entries={timeline} />
            </Panel>
          </div>
          <Panel title="Cost" titleId="print-cost">
            {cost.complete ? (
              <dl className="flex flex-col divide-y divide-border text-md">
                <Fact label={`Filament · ${Number(usedGrams.toFixed(1))} g`} value={usd(cost.filament)} />
                <Fact label="Electricity" value={usd(cost.electricity)} />
                <Fact label="Machine wear" value={usd(cost.wear)} />
                <Fact label="Job cost" value={usd(job.jobCostUsd ?? cost.total)} strong />
                <Fact label="Per piece" value={perPiece != null ? usd(perPiece) : "—"} />
                {/* Not part of the job cost (audit Dec 30: listed above the total, they looked added in). */}
                {allowance ? (
                  <Fact label="Failure allowance, added to the cost per piece" value={usd(allowance)} muted />
                ) : null}
                {cost.wasteTotal > 0 ? (
                  <Fact label="Waste, already in the job cost" value={usd(cost.wasteTotal)} muted />
                ) : null}
              </dl>
            ) : (
              <p className="text-sm text-ink-muted">Cost incomplete: a price was missing when it finished.</p>
            )}
          </Panel>
        </div>
      )}
    </div>
  );
}

function Fact({ label, value, strong, muted }: { label: string; value: string; strong?: boolean; muted?: boolean }) {
  return (
    <div
      className={
        strong
          ? "flex justify-between gap-3 py-2 font-bold"
          : muted
            ? "flex justify-between gap-3 py-2 text-sm text-ink-muted"
            : "flex justify-between gap-3 py-2"
      }
    >
      <dt>{label}</dt>
      <dd className="text-right tabular-nums">{value}</dd>
    </div>
  );
}
