-- Dec 28: a product's stock item carries the product's name, but renaming a product didn't follow
-- it there. Put every product's current name on its stock item once, logged in Change history.
with stale as (
  select si.id, si.name as old_name,
         case when p.variant is not null and p.variant <> '' then p.name || ' (' || p.variant || ')' else p.name end as new_name
  from stock_items si
  join products p on p.id = si.product_id
),
changed as (
  update stock_items si
     set name = s.new_name, updated_at = now()
    from stale s
   where si.id = s.id and si.name is distinct from s.new_name
  returning si.id, s.old_name, s.new_name
)
insert into edit_log (table_name, row_id, field, old_value, new_value, reason, action)
select 'stock_items', id, 'name', to_jsonb(old_name), to_jsonb(new_name), 'Its product was renamed', 'edit'
from changed;
