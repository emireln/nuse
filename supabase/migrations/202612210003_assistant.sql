begin;

create table public.ai_conversations (
  id uuid primary key,
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title text not null check (char_length(btrim(title)) between 1 and 80),
  updated_at timestamptz not null default now(),
  unique (id, owner_id)
);
create index ai_conversations_owner_recent on public.ai_conversations(owner_id, updated_at desc);

create table public.ai_messages (
  id uuid primary key,
  owner_id uuid not null default auth.uid(),
  conversation_id uuid not null,
  role text not null check (role in ('user', 'assistant', 'note')),
  content text not null check (char_length(content) between 1 and 12000),
  created_at timestamptz not null default now(),
  foreign key (conversation_id, owner_id) references public.ai_conversations(id, owner_id) on delete cascade
);
create index ai_messages_conversation_time on public.ai_messages(conversation_id, created_at, id);

alter table public.ai_conversations enable row level security;
alter table public.ai_messages enable row level security;
revoke all on public.ai_conversations, public.ai_messages from public, anon, authenticated;
grant select, delete on public.ai_conversations to authenticated;
grant insert (id, title, updated_at), update (id, title, updated_at) on public.ai_conversations to authenticated;
grant select on public.ai_messages to authenticated;
grant insert (id, conversation_id, role, content, created_at) on public.ai_messages to authenticated;

create policy ai_conversation_read on public.ai_conversations for select to authenticated
  using ((select auth.uid()) = owner_id);
create policy ai_conversation_create on public.ai_conversations for insert to authenticated
  with check ((select auth.uid()) = owner_id);
create policy ai_conversation_update on public.ai_conversations for update to authenticated
  using ((select auth.uid()) = owner_id) with check ((select auth.uid()) = owner_id);
create policy ai_conversation_delete on public.ai_conversations for delete to authenticated
  using ((select auth.uid()) = owner_id);
create policy ai_messages_read on public.ai_messages for select to authenticated
  using ((select auth.uid()) = owner_id);
create policy ai_messages_append on public.ai_messages for insert to authenticated
  with check ((select auth.uid()) = owner_id and exists (
    select 1 from public.ai_conversations c where c.id = conversation_id and c.owner_id = (select auth.uid())
  ));

commit;
