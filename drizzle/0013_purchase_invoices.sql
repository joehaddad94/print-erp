CREATE TABLE "purchases" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "purchases_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"notes" text,
	"extra" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"spent_on" date DEFAULT now() NOT NULL,
	"supplier_id" integer,
	"currency" "currency" DEFAULT 'USD' NOT NULL,
	"rate_to_usd" numeric(24, 14) DEFAULT 1 NOT NULL,
	"payment_method" "payment_method",
	"reference" text,
	CONSTRAINT "purchases_rate_positive" CHECK ("purchases"."rate_to_usd" > 0),
	CONSTRAINT "purchases_usd_rate_is_one" CHECK ("purchases"."currency" <> 'USD' or "purchases"."rate_to_usd" = 1)
);
--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN "purchase_id" integer;--> statement-breakpoint
ALTER TABLE "purchases" ADD CONSTRAINT "purchases_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_purchase_id_purchases_id_fk" FOREIGN KEY ("purchase_id") REFERENCES "public"."purchases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Existing purchase lines become invoices (Joe, Dec 4): lines bought on the same day from the same
-- supplier, in the same currency, rate and payment method, are one invoice. Lines with no supplier,
-- and deleted lines, become an invoice each. The key rides in `extra` only during this migration.
WITH keyed AS (
	SELECT e.id, e.spent_on, e.supplier_id, e.currency, e.rate_to_usd, e.payment_method, e.deleted_at,
		CASE WHEN e.supplier_id IS NULL OR e.deleted_at IS NOT NULL THEN 'line:' || e.id
			ELSE concat_ws('|', e.spent_on, e.supplier_id, e.currency, e.rate_to_usd, coalesce(e.payment_method::text, '-'))
		END AS k
	FROM "expenses" e
	WHERE e.category IN ('filament', 'packaging', 'machine') AND e.purchase_id IS NULL
)
INSERT INTO "purchases" ("spent_on", "supplier_id", "currency", "rate_to_usd", "payment_method", "created_at", "extra")
SELECT min(spent_on), min(supplier_id), min(currency::text)::"currency", min(rate_to_usd), min(payment_method::text)::"payment_method",
	now(), jsonb_build_object('group_key', k)
FROM keyed GROUP BY k;
--> statement-breakpoint
UPDATE "expenses" e SET "purchase_id" = p.id
FROM "purchases" p
WHERE e.purchase_id IS NULL AND e.category IN ('filament', 'packaging', 'machine')
	AND p.extra->>'group_key' = CASE WHEN e.supplier_id IS NULL OR e.deleted_at IS NOT NULL THEN 'line:' || e.id
		ELSE concat_ws('|', e.spent_on, e.supplier_id, e.currency, e.rate_to_usd, coalesce(e.payment_method::text, '-'))
	END;
--> statement-breakpoint
UPDATE "purchases" SET "extra" = "extra" - 'group_key' WHERE "extra" ? 'group_key';
--> statement-breakpoint
ALTER TABLE "purchases" ENABLE ROW LEVEL SECURITY;
