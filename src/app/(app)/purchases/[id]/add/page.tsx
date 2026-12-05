import { notFound } from "next/navigation";
import { PurchaseForm } from "@/components/expenses/purchase-form";
import { PageHeader } from "@/components/ui";
import { db } from "@/db";
import { requireUser } from "@/server/auth/session";
import { purchaseStockOptions } from "@/server/expenses/service";
import { addPurchaseLinesAction } from "@/server/purchases/actions";
import { getPurchase } from "@/server/purchases/service";
import { expenseFormOptions } from "../../../expenses/options";

/** Add items to a purchase already saved: same item rows as Add purchase, the invoice's details kept. */
export default async function AddPurchaseItemsPage({ params }: PageProps<"/purchases/[id]/add">) {
  await requireUser();
  const id = Number((await params).id);
  const p = Number.isInteger(id) ? await getPurchase(db(), id) : null;
  if (!p) notFound();
  const [opts, stock] = await Promise.all([expenseFormOptions(), purchaseStockOptions(db())]);
  const label = [p.supplierName ?? "this purchase", p.spentOn].join(", ");
  return (
    <div className="flex flex-col gap-5">
      <PageHeader back={{ href: `/purchases/${id}`, label: p.supplierName ?? "Purchase" }} title="Add item" />
      <PurchaseForm
        action={addPurchaseLinesAction.bind(null, id)}
        defaults={{ spentOn: p.spentOn, currency: p.currency }}
        addTo={{ label, currency: p.currency, rateToUsd: p.rateToUsd }}
        cancelHref={`/purchases/${id}`}
        stock={stock}
        suppliers={opts.suppliers}
        brands={opts.brands}
        lbpRate={opts.lbpRate}
      />
    </div>
  );
}
