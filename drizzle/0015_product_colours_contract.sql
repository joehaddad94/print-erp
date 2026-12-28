-- Dec 28 (Joe): one product in several colours. A product gets one stock item per colour; the stock
-- it already has stays on its item with no colour ("No colour"). Prints and order lines get a colour
-- (order line null = any colour). Contract only because the one-item-per-product index is replaced.
DROP INDEX "stock_items_product_uq";--> statement-breakpoint
ALTER TABLE "print_job_items" ADD COLUMN "color" text;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "color" text;--> statement-breakpoint
CREATE UNIQUE INDEX "stock_items_product_colour_uq" ON "stock_items" USING btree ("product_id",lower(coalesce("color", ''))) WHERE "stock_items"."product_id" is not null and "stock_items"."deleted_at" is null;--> statement-breakpoint
CREATE VIEW "public"."product_stock" AS (
  with items as (
    select si.product_id, coalesce(m.on_hand, 0) as on_hand,
           (select mv.avg_unit_cost_after_usd
              from stock_movements mv
             where mv.stock_item_id = si.id and mv.deleted_at is null and mv.avg_unit_cost_after_usd is not null
             order by mv.moved_at desc, mv.id desc
             limit 1) as avg_cost
    from stock_items si
    left join (
      select stock_item_id, sum(amount) as on_hand
      from stock_movements
      where deleted_at is null
      group by stock_item_id
    ) m on m.stock_item_id = si.id
    where si.deleted_at is null and si.product_id is not null
  ), per_product as (
    select product_id,
           sum(on_hand) as on_hand,
           coalesce(
             sum(on_hand * avg_cost) filter (where on_hand > 0 and avg_cost is not null)
               / nullif(sum(on_hand) filter (where on_hand > 0 and avg_cost is not null), 0),
             max(avg_cost)
           ) as avg_cost
    from items
    group by product_id
  ), reserved as (
    select oi.product_id, sum(oi.qty_reserved) as reserved
    from order_items oi
    join orders o on o.id = oi.order_id
    where oi.deleted_at is null and o.deleted_at is null
      and o.status not in ('delivered', 'cancelled')
    group by oi.product_id
  )
  select p.id as product_id,
         coalesce(pp.on_hand, 0) as on_hand,
         coalesce(r.reserved, 0) as reserved,
         coalesce(pp.on_hand, 0) - coalesce(r.reserved, 0) as available,
         pp.avg_cost as avg_unit_cost_usd
  from products p
  left join per_product pp on pp.product_id = p.id
  left join reserved r on r.product_id = p.id
);--> statement-breakpoint
ALTER VIEW "public"."product_stock" SET (security_invoker = true);--> statement-breakpoint
CREATE OR REPLACE VIEW "public"."stock_available" AS (
  select si.id as stock_item_id,
         coalesce(m.on_hand, 0) as on_hand,
         coalesce(r.reserved, 0) as reserved,
         coalesce(m.on_hand, 0) - coalesce(r.reserved, 0) as available
  from stock_items si
  left join (
    select stock_item_id, sum(amount) as on_hand
    from stock_movements
    where deleted_at is null
    group by stock_item_id
  ) m on m.stock_item_id = si.id
  left join (
    select oi.product_id, lower(oi.color) as colour, sum(oi.qty_reserved) as reserved
    from order_items oi
    join orders o on o.id = oi.order_id
    where oi.deleted_at is null and o.deleted_at is null
      and o.status not in ('delivered', 'cancelled')
    group by oi.product_id, lower(oi.color)
  ) r on r.product_id = si.product_id and coalesce(r.colour, '') = lower(coalesce(si.color, ''))
  where si.deleted_at is null
);--> statement-breakpoint
ALTER VIEW "public"."stock_available" SET (security_invoker = true);
