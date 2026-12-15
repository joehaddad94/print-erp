import { Link } from "@/components/ui/link";
import { StartForm } from "@/components/printing/start-form";
import { EmptyState, PageHeader, buttonClass } from "@/components/ui";
import { db } from "@/db";
import { requireUser } from "@/server/auth/session";
import { printAgain, startOptions } from "@/server/printing/service";
import { importOptions } from "../recipes/options";

export default async function StartPrintPage({ searchParams }: PageProps<"/print">) {
  await requireUser();
  const sp = await searchParams;
  const recipe = sp.recipe;
  // "Print again" on a past print (Dec 15): Start opens filled in from that job.
  const againId = typeof sp.again === "string" ? Number(sp.again) : NaN;
  const [options, fileOpts, again] = await Promise.all([
    startOptions(db()),
    importOptions(),
    Number.isInteger(againId) && againId > 0 ? printAgain(db(), againId) : null,
  ]);
  // Start can take a .gcode directly (Nov 26), unless file storage isn't connected on Vercel.
  const fileAvailable = !(process.env.VERCEL && fileOpts.mode === "local");
  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        back={again ? { href: `/print/${again.jobId}`, label: `Print #${again.jobId}` } : undefined}
        title={again ? "Print again" : "Start print"}
        description={
          again
            ? `A new print, filled in from print #${again.jobId}. Change anything before you start. Cost uses today's prices.`
            : "Pick what you are printing. Cost is worked out as you go."
        }
      />
      {options.recipes.length === 0 && !fileAvailable ? (
        <EmptyState title="No recipes yet">
          <Link href="/recipes/import" className={buttonClass("primary")}>
            Import G-code
          </Link>
        </EmptyState>
      ) : options.printers.length === 0 ? (
        <EmptyState title="No active printer">Add one under Machines.</EmptyState>
      ) : options.filaments.length === 0 ? (
        <EmptyState title="No filament yet">
          <Link href="/purchases/new" className={buttonClass("primary")}>
            Add a filament purchase
          </Link>
        </EmptyState>
      ) : (
        <StartForm
          options={options}
          file={{ ...fileOpts, available: fileAvailable }}
          initialRecipeId={
            again?.recipeId != null ? String(again.recipeId) : typeof recipe === "string" ? recipe : undefined
          }
          again={again ?? undefined}
        />
      )}
    </div>
  );
}
