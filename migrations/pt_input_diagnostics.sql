-- Apply once after verified backup. No changes to patient tables.
begin;
create extension if not exists pg_cron;
create schema pt_diag;
revoke all on schema pt_diag from public, anon, authenticated;
create table pt_diag.keys (
  device integer primary key generated always as identity,
  digest bytea unique not null,
  reader boolean not null default false,
  enabled boolean not null default true
);
create table pt_diag.events (
  id bigint generated always as identity primary key,
  device integer not null references pt_diag.keys,
  occurred timestamptz not null,
  reason smallint not null check(reason between 0 and 6),
  details integer[] not null
);
alter table pt_diag.keys enable row level security;
alter table pt_diag.events enable row level security;
revoke all on pt_diag.keys, pt_diag.events from public, anon, authenticated;
create index on pt_diag.events(device,reason,occurred);
create index on pt_diag.events(occurred);
-- Only the database operator can issue a key. Plaintext is returned once.
create function pt_diag.issue(is_reader boolean) returns table(pc integer, secret text)
language plpgsql set search_path = '' as $$
begin
  secret := replace(gen_random_uuid()::text || gen_random_uuid()::text,'-','');
  insert into pt_diag.keys(digest,reader) values(sha256(convert_to(secret,'UTF8')),is_reader)
  returning device into pc;
  return next;
end $$;
revoke all on function pt_diag.issue(boolean) from public, anon, authenticated;

create function public.pt_diag_verify(token text) returns integer
language sql stable security definer set search_path = '' as $$
  select device from pt_diag.keys where enabled and not reader and digest=sha256(convert_to(token,'UTF8'))
$$;
revoke all on function public.pt_diag_verify(text) from public, authenticated;
grant execute on function public.pt_diag_verify(text) to anon;

create function public.pt_diag_send(token text, ts bigint, kind integer, info integer[])
returns boolean language plpgsql security definer set search_path = '' as $$
declare pc integer; t timestamptz;
begin
  select device into pc from pt_diag.keys where enabled and not reader
    and digest=sha256(convert_to(token,'UTF8')) for update;
  if pc is null then raise insufficient_privilege; end if;
  if ts is null or ts < 1 or ts > 8640000000000000 or kind is null or kind not between 0 and 6
    or info is null or array_ndims(info) is distinct from 1 or array_lower(info,1) <> 1
    or cardinality(info) <> 7 or array_position(info,null) is not null
    or 0 > any(info) or info[1]>999999 or info[2]>10 or info[3]>5 or info[4]>127
    or info[5]>60000 or info[6]>9 or info[7]>100000 then raise invalid_parameter_value; end if;
  t := to_timestamp(ts/1000.0);
  if t < now()-interval '30 days' or t > now()+interval '5 minutes' then return false; end if;
  if exists(select from pt_diag.events where device=pc and reason=kind
    and occurred > t-interval '5 minutes' and occurred < t+interval '5 minutes') then return false; end if;
  insert into pt_diag.events(device,occurred,reason,details) values(pc,t,kind,info);
  return true;
end $$;
create function public.pt_diag_read(token text, before_id bigint default null)
returns table(id bigint, device integer, occurred timestamptz, reason smallint, details integer[])
language plpgsql security definer set search_path = '' as $$
begin
  if not exists(select from pt_diag.keys where enabled and reader
      and digest=sha256(convert_to(token,'UTF8'))) then raise insufficient_privilege; end if;
  return query select e.id,e.device,e.occurred,e.reason,e.details from pt_diag.events e
    where e.occurred>=now()-interval '30 days' and (before_id is null or e.id<before_id)
    order by e.id desc limit 50;
end $$;
revoke all on function public.pt_diag_send(text,bigint,integer,integer[]), public.pt_diag_read(text,bigint) from public, authenticated;
grant execute on function public.pt_diag_send(text,bigint,integer,integer[]), public.pt_diag_read(text,bigint) to anon;
select cron.schedule('pt-diag-retention','17 * * * *',
  $$delete from pt_diag.events where occurred < now()-interval '30 days'$$);
commit;
