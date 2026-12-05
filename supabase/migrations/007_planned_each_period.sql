-- Planned items can repeat each pay period (applied 2026-12-05): first on the due date, then at
-- the start of each following period (1st / 15th), through end_date. jar_id (already a column)
-- now means "this money is moving to that jar": when it lands in Joint Savings it goes there.
alter table public.planned_items drop constraint if exists planned_items_recurrence_check;
alter table public.planned_items add constraint planned_items_recurrence_check
  check (recurrence in ('one_time', 'monthly', 'per_period'));
