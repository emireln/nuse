begin;

create table public.configurations (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 80),
  selections jsonb not null default '[]',
  created_at timestamptz not null default now(),
  constraint valid_selections check (
    case when jsonb_typeof(selections) = 'array' then
      jsonb_array_length(selections) <= 500
      and octet_length(selections::text) <= 40000
      and not jsonb_path_exists(selections, '$[*] ? (@.type() != "string")')
    else false end
  ),
  unique (id, owner_id)
);
create index configurations_owner on public.configurations (owner_id, created_at desc);

create table public.configuration_shares (
  code uuid primary key default gen_random_uuid(),
  configuration_id uuid not null,
  owner_id uuid not null default auth.uid(),
  created_at timestamptz not null default now(),
  foreign key (configuration_id, owner_id)
    references public.configurations (id, owner_id) on delete cascade,
  unique (configuration_id)
);
create index configuration_shares_owner on public.configuration_shares (owner_id);

alter table public.configurations enable row level security;
alter table public.configuration_shares enable row level security;

revoke all on public.configurations, public.configuration_shares from anon, authenticated;
grant select, delete on public.configurations to authenticated;
grant insert (name, selections), update (name, selections) on public.configurations to authenticated;
grant select, delete on public.configuration_shares to authenticated;
grant insert (configuration_id) on public.configuration_shares to authenticated;

create policy configurations_read on public.configurations
  for select to authenticated using ((select auth.uid()) = owner_id);
create policy configurations_insert on public.configurations
  for insert to authenticated with check ((select auth.uid()) = owner_id);
create policy configurations_update on public.configurations
  for update to authenticated using ((select auth.uid()) = owner_id)
  with check ((select auth.uid()) = owner_id);
create policy configurations_delete on public.configurations
  for delete to authenticated using ((select auth.uid()) = owner_id);

create policy shares_read on public.configuration_shares
  for select to authenticated using ((select auth.uid()) = owner_id);
create policy shares_create on public.configuration_shares
  for insert to authenticated with check (
    (select auth.uid()) = owner_id and exists (
      select 1 from public.configurations c
      where c.id = configuration_id and c.owner_id = configuration_shares.owner_id
    )
  );
create policy shares_revoke on public.configuration_shares
  for delete to authenticated using ((select auth.uid()) = owner_id);

create function public.open_configuration_share(share_code uuid)
returns table (name text, selections jsonb)
language sql
stable
security definer
set search_path = ''
as $$
  select c.name, c.selections
  from public.configuration_shares s
  join public.configurations c on c.id = s.configuration_id and c.owner_id = s.owner_id
  where s.code = share_code and (select auth.uid()) is not null;
$$;

revoke all on function public.open_configuration_share(uuid) from public, anon;
grant execute on function public.open_configuration_share(uuid) to authenticated;

commit;
