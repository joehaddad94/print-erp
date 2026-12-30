-- Contract only in name: the one DROP re-adds stock_items_unit_matches_type wider (machine_part = pieces). Nothing is lost.
ALTER TYPE "public"."stock_item_type" ADD VALUE 'machine_part';--> statement-breakpoint
ALTER TYPE "public"."movement_reason" ADD VALUE 'fitted';--> statement-breakpoint
ALTER TYPE "public"."expense_category" ADD VALUE 'machine_part';--> statement-breakpoint
ALTER TABLE "stock_items" DROP CONSTRAINT "stock_items_unit_matches_type";--> statement-breakpoint
ALTER TABLE "stock_movements" ADD COLUMN "machine_id" integer;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_machine_id_machines_id_fk" FOREIGN KEY ("machine_id") REFERENCES "public"."machines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "stock_movements_machine_idx" ON "stock_movements" USING btree ("machine_id");--> statement-breakpoint
ALTER TABLE "stock_items" ADD CONSTRAINT "stock_items_unit_matches_type" CHECK (("stock_items"."type" = 'filament' and "stock_items"."unit" = 'grams') or ("stock_items"."type"::text in ('finished_product','printed_part','machine_part') and "stock_items"."unit" = 'pieces') or "stock_items"."type" = 'consumable');