-- Jar caps (applied 2026-12-05). A jar with a cap stops filling at that amount during a jar
-- funding split; the rest of its allotment goes to its overflow jar (or Loose Change if none).
-- Money added by hand can still take a jar past its cap.

alter table public.jars add column if not exists cap_amount numeric(12,2) check (cap_amount is null or cap_amount > 0);
alter table public.jars add column if not exists overflow_jar_id uuid references public.jars(id) on delete set null;

-- Rebuild the balances view so it includes the new columns.
drop view if exists public.jar_balances;
create view public.jar_balances with (security_invoker = true) as
  select j.*, coalesce(sum(a.amount), 0)::numeric(12,2) as balance
  from public.jars j left join public.allocations a on a.jar_id = j.id
  group by j.id;
grant select on public.jar_balances to authenticated, service_role;

-- The "Split across the jars" button follows the caps too.
create or replace function public.jar_record_deposit(p_amount numeric, p_note text default null)
returns text language plpgsql security invoker set search_path = public as $$
declare v_total numeric; v_catch uuid; j record; v_room numeric; v_give numeric;
begin
  if not private.is_member() then raise exception 'Not allowed'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Amount must be more than $0'; end if;
  select coalesce(sum(per_deposit),0) into v_total from public.jars where not archived;
  select id into v_catch from public.jars where is_catch_all;
  if p_amount <> v_total then
    insert into public.allocations (jar_id, amount, kind, note) values (v_catch, p_amount, 'manual', coalesce(p_note,'Deposit'));
    return 'catch_all';
  end if;
  for j in select jb.id, jb.name, jb.per_deposit, jb.cap_amount, jb.balance,
                  coalesce((select o.id from public.jars o where o.id = jb.overflow_jar_id and not o.archived), v_catch) as overflow_to
           from public.jar_balances jb where not jb.archived and jb.per_deposit > 0 order by jb.sort_order loop
    v_room := case when j.cap_amount is null then j.per_deposit else greatest(0, j.cap_amount - j.balance) end;
    v_give := least(j.per_deposit, v_room);
    if v_give > 0 then
      insert into public.allocations (jar_id, amount, kind, note) values (j.id, v_give, 'auto_split', coalesce(p_note,'Jar funding'));
    end if;
    if j.per_deposit - v_give > 0 then
      insert into public.allocations (jar_id, amount, kind, note)
        values (j.overflow_to, j.per_deposit - v_give, 'auto_split', coalesce(p_note,'Jar funding') || ' · over ' || j.name || '''s cap');
    end if;
  end loop;
  return 'split';
end $$;

-- Starting caps: Health and Beauty and Kids and Pet Care stop at $1,000; extra goes to Home Maintenance.
update public.jars set cap_amount = 1000,
  overflow_jar_id = (select id from public.jars where name = 'Home Maintenance and Subscriptions' and not archived limit 1)
where name in ('Health and Beauty', 'Kids and Pet Care') and not archived;
