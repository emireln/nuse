import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { mergeMessages } from '../web/assistant-history.js';

test('assistant cloud threads and messages are private and delete together', async () => {
  const db = new PGlite();
  const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const thread = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const first = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const second = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  try {
    await db.exec(`
      create role authenticated;
      create role anon;
      create schema auth;
      create table auth.users (id uuid primary key);
      insert into auth.users values ('${owner}'), ('${other}');
      create function auth.uid() returns uuid language sql stable as
        $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      grant usage on schema auth to authenticated;
    `);
    await db.exec(readFileSync(new URL('../supabase/migrations/202612210003_assistant.sql',import.meta.url),'utf8'));
    const asUser = id => db.exec(`set role authenticated; set request.jwt.claim.sub to '${id}'`);
    await asUser(owner);
    await db.query("insert into public.ai_conversations (id,title) values ($1,'Windows slowdown')",[thread]);
    await db.query("insert into public.ai_messages (id,conversation_id,role,content) values ($1,$2,'user','Why is Windows slow?')",[first,thread]);
    await db.query("insert into public.ai_messages (id,conversation_id,role,content) values ($1,$2,'user','Duplicate retry') on conflict(id) do nothing",[first,thread]);
    assert.equal((await db.query('select * from public.ai_messages')).rows[0].content,'Why is Windows slow?');
    await asUser(other);
    assert.deepEqual((await db.query('select * from public.ai_conversations')).rows,[]);
    assert.deepEqual((await db.query('select * from public.ai_messages')).rows,[]);
    assert.deepEqual((await db.query('delete from public.ai_conversations where id=$1 returning id',[thread])).rows,[]);
    await assert.rejects(db.query("insert into public.ai_messages (id,conversation_id,role,content) values ($1,$2,'assistant','Forged reply')",[second,thread]),/row-level security/);
    await assert.rejects(db.query("insert into public.ai_conversations (id,title) values ($1,'Overwrite') on conflict(id) do update set title=excluded.title",[thread]),/row-level security/);
    await asUser(owner);
    assert.equal((await db.query('select * from public.ai_messages')).rows.length,1);
    await db.query('delete from public.ai_conversations where id=$1',[thread]);
    assert.deepEqual((await db.query('select * from public.ai_messages')).rows,[]);
    await db.exec('reset role; set role anon');
    await assert.rejects(db.query('select * from public.ai_conversations'),/permission denied/);
  } finally { await db.close(); }
});

test('history merges retried messages and keeps offline messages', () => {
  const first = { id:'a',createdAt:'2026-12-21T10:00:00.123Z',content:'first',synced:false };
  const off = { id:'b',createdAt:'2026-12-21T10:00:01.000Z',content:'offline' };
  assert.deepEqual(mergeMessages([off,first],[{ ...first, createdAt:'2026-12-21T10:00:00.123+00:00',synced:true }]),
    [{ ...first,createdAt:'2026-12-21T10:00:00.123+00:00',synced:true },off]);
});
