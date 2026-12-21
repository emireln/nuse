begin;

create table public.profiles (
  id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  handle text unique not null check (handle ~ '^[a-z0-9_]{3,24}$'),
  display_name text not null check (char_length(btrim(display_name)) between 1 and 48),
  bio text not null default '' check (char_length(bio) <= 160),
  avatar_revision uuid
);

create table public.friendships (
  id uuid primary key default gen_random_uuid(),
  user_low uuid not null references public.profiles(id) on delete cascade,
  user_high uuid not null references public.profiles(id) on delete cascade,
  requested_by uuid not null references public.profiles(id) on delete cascade,
  accepted boolean not null default false,
  created_at timestamptz not null default now(),
  unique (user_low, user_high),
  check (user_low < user_high and requested_by in (user_low, user_high))
);
create index friendships_user_high on public.friendships(user_high);

create table public.pc_builds (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 48),
  cpu text not null default '' check (char_length(cpu) <= 120),
  gpu text not null default '' check (char_length(gpu) <= 120),
  memory text not null default '' check (char_length(memory) <= 120),
  motherboard text not null default '' check (char_length(motherboard) <= 120),
  storage text not null default '' check (char_length(storage) <= 120),
  os text not null default '' check (char_length(os) <= 120),
  share_with_friends boolean not null default false
);
create index pc_builds_owner on public.pc_builds(owner_id);

create table public.friend_configuration_shares (
  id uuid primary key default gen_random_uuid(),
  configuration_id uuid not null,
  sender_id uuid not null,
  recipient_id uuid not null references public.profiles(id) on delete cascade,
  friendship_id uuid not null references public.friendships(id) on delete cascade,
  created_at timestamptz not null default now(),
  foreign key (configuration_id, sender_id)
    references public.configurations(id, owner_id) on delete cascade,
  unique (configuration_id, recipient_id),
  check (sender_id <> recipient_id)
);
create index friend_config_shares_recipient on public.friend_configuration_shares(recipient_id);
create index friend_config_shares_friendship on public.friend_configuration_shares(friendship_id);

alter table public.profiles enable row level security;
alter table public.friendships enable row level security;
alter table public.pc_builds enable row level security;
alter table public.friend_configuration_shares enable row level security;

revoke all on public.profiles, public.friendships, public.pc_builds, public.friend_configuration_shares from public, anon, authenticated;
grant select on public.profiles to authenticated;
grant insert (handle, display_name, bio), update (handle, display_name, bio, avatar_revision) on public.profiles to authenticated;
grant select, delete on public.friendships to authenticated;
grant select, delete on public.pc_builds to authenticated;
grant insert (name, cpu, gpu, memory, motherboard, storage, os, share_with_friends),
      update (name, cpu, gpu, memory, motherboard, storage, os, share_with_friends)
  on public.pc_builds to authenticated;
grant select, delete on public.friend_configuration_shares to authenticated;

create function public.nuse_are_friends(other_user uuid)
returns boolean language sql stable security invoker set search_path = ''
as $$
  select exists (
    select 1 from public.friendships f
    where f.user_low = least((select auth.uid()), other_user)
      and f.user_high = greatest((select auth.uid()), other_user)
      and f.accepted
  );
$$;

create policy friendships_participants_read on public.friendships for select to authenticated
  using ((select auth.uid()) in (user_low, user_high));
create policy friendships_participants_remove on public.friendships for delete to authenticated
  using ((select auth.uid()) in (user_low, user_high));

create policy profiles_friends_read on public.profiles for select to authenticated
  using ((select auth.uid()) = id or public.nuse_are_friends(id));
create policy profiles_owner_insert on public.profiles for insert to authenticated
  with check ((select auth.uid()) = id);
create policy profiles_owner_update on public.profiles for update to authenticated
  using ((select auth.uid()) = id) with check ((select auth.uid()) = id);

create policy pc_builds_read on public.pc_builds for select to authenticated
  using ((select auth.uid()) = owner_id or (share_with_friends and public.nuse_are_friends(owner_id)));
create policy pc_builds_insert on public.pc_builds for insert to authenticated
  with check ((select auth.uid()) = owner_id);
create policy pc_builds_update on public.pc_builds for update to authenticated
  using ((select auth.uid()) = owner_id) with check ((select auth.uid()) = owner_id);
create policy pc_builds_delete on public.pc_builds for delete to authenticated
  using ((select auth.uid()) = owner_id);

create policy friend_shares_participants_read on public.friend_configuration_shares for select to authenticated
  using ((select auth.uid()) in (sender_id, recipient_id));
create policy friend_shares_participants_delete on public.friend_configuration_shares for delete to authenticated
  using ((select auth.uid()) in (sender_id, recipient_id));

create function public.nuse_request_friend(friend_handle text)
returns uuid language plpgsql volatile security definer set search_path = ''
as $$
declare
  viewer uuid := auth.uid();
  target uuid;
  request_id uuid;
begin
  if viewer is null or not exists (select 1 from public.profiles where id = viewer) then
    raise exception using errcode = 'P0001', message = 'profile_required';
  end if;
  select id into target from public.profiles where handle = lower(btrim(friend_handle));
  if target is null or target = viewer then
    raise exception using errcode = 'P0001', message = 'friend_not_found';
  end if;
  insert into public.friendships (user_low, user_high, requested_by)
  values (least(viewer, target), greatest(viewer, target), viewer)
  on conflict (user_low, user_high) do nothing returning id into request_id;
  if request_id is null then
    raise exception using errcode = 'P0001', message = 'friend_exists';
  end if;
  return request_id;
end;
$$;

create function public.nuse_accept_friend(request_id uuid)
returns boolean language sql volatile security definer set search_path = ''
as $$
  with accepted_request as (
    update public.friendships
    set accepted = true
    where id = request_id and not accepted
      and (select auth.uid()) in (user_low, user_high)
      and requested_by <> (select auth.uid())
    returning id
  )
  select exists (select 1 from accepted_request);
$$;

create function public.nuse_friend_directory()
returns table (friendship_id uuid, profile_id uuid, handle text, display_name text, accepted boolean, outgoing boolean)
language sql stable security definer set search_path = ''
as $$
  select f.id, p.id, p.handle, p.display_name, f.accepted, f.requested_by = (select auth.uid())
  from public.friendships f
  join public.profiles p on p.id =
    case when f.user_low = (select auth.uid()) then f.user_high else f.user_low end
  where (select auth.uid()) in (f.user_low, f.user_high)
  order by f.accepted desc, f.created_at desc;
$$;

create function public.nuse_share_with_friend(config_id uuid, friend_id uuid)
returns uuid language plpgsql volatile security definer set search_path = ''
as $$
declare
  viewer uuid := auth.uid();
  relation_id uuid;
  share_id uuid;
begin
  select id into relation_id from public.friendships
  where user_low = least(viewer, friend_id) and user_high = greatest(viewer, friend_id) and accepted
  for key share;
  if viewer is null or relation_id is null or not exists (
    select 1 from public.configurations where id = config_id and owner_id = viewer
  ) then
    raise exception using errcode = 'P0001', message = 'share_unavailable';
  end if;
  insert into public.friend_configuration_shares (configuration_id, sender_id, recipient_id, friendship_id)
  values (config_id, viewer, friend_id, relation_id)
  on conflict (configuration_id, recipient_id) do update set created_at = now()
  returning id into share_id;
  return share_id;
end;
$$;

create function public.nuse_friend_share_list()
returns table (id uuid, name text, counterpart text, incoming boolean)
language sql stable security definer set search_path = ''
as $$
  select s.id, c.name, p.display_name, s.recipient_id = (select auth.uid())
  from public.friend_configuration_shares s
  join public.configurations c on c.id = s.configuration_id and c.owner_id = s.sender_id
  join public.profiles p on p.id =
    case when s.recipient_id = (select auth.uid()) then s.sender_id else s.recipient_id end
  where (select auth.uid()) in (s.sender_id, s.recipient_id)
  order by s.created_at desc;
$$;

create function public.nuse_open_friend_share(share_id uuid)
returns table (name text, selections jsonb)
language sql stable security definer set search_path = ''
as $$
  select c.name, c.selections
  from public.friend_configuration_shares s
  join public.configurations c on c.id = s.configuration_id and c.owner_id = s.sender_id
  where s.id = share_id and s.recipient_id = (select auth.uid());
$$;

revoke all on function public.nuse_are_friends(uuid), public.nuse_request_friend(text), public.nuse_accept_friend(uuid),
  public.nuse_friend_directory(), public.nuse_share_with_friend(uuid, uuid), public.nuse_friend_share_list(),
  public.nuse_open_friend_share(uuid) from public, anon;
grant execute on function public.nuse_are_friends(uuid), public.nuse_request_friend(text), public.nuse_accept_friend(uuid),
  public.nuse_friend_directory(), public.nuse_share_with_friend(uuid, uuid), public.nuse_friend_share_list(),
  public.nuse_open_friend_share(uuid) to authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('nuse-avatars', 'nuse-avatars', false, 102400, array['image/webp']);

create policy nuse_avatar_read on storage.objects for select to authenticated using (
  bucket_id = 'nuse-avatars' and exists (
    select 1 from public.profiles p where name = p.id::text || '/avatar.webp'
  )
);
create policy nuse_avatar_insert on storage.objects for insert to authenticated with check (
  bucket_id = 'nuse-avatars' and name = (select auth.uid())::text || '/avatar.webp'
  and exists (select 1 from public.profiles p where p.id = (select auth.uid()))
);
create policy nuse_avatar_replace on storage.objects for update to authenticated
  using (bucket_id = 'nuse-avatars' and name = (select auth.uid())::text || '/avatar.webp')
  with check (bucket_id = 'nuse-avatars' and name = (select auth.uid())::text || '/avatar.webp');
create policy nuse_avatar_delete on storage.objects for delete to authenticated
  using (bucket_id = 'nuse-avatars' and name = (select auth.uid())::text || '/avatar.webp');

commit;
