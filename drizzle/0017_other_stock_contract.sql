-- Contract only in name: the one DROP re-adds stock_items_unit_matches_type wider (other = pieces). Nothing is lost.
ALTER TYPE "public"."stock_item_type" ADD VALUE 'other';--> statement-breakpoint
ALTER TYPE "public"."expense_category" ADD VALUE 'other_stock';--> statement-breakpoint
ALTER TABLE "stock_items" DROP CONSTRAINT "stock_items_unit_matches_type";--> statement-breakpoint
ALTER TABLE "stock_items" ADD CONSTRAINT "stock_items_unit_matches_type" CHECK (("stock_items"."type" = 'filament' and "stock_items"."unit" = 'grams') or ("stock_items"."type"::text in ('finished_product','printed_part','machine_part','other') and "stock_items"."unit" = 'pieces') or "stock_items"."type" = 'consumable');