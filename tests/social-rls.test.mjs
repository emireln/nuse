import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const friend = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const stranger = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const migration = name => readFileSync(new URL(`../supabase/migrations/${name}.sql`, import.meta.url), 'utf8');

test('profiles, PCs, avatars and configuration sharing enforce relationship and ownership rules', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role authenticated;
      create role anon;
      create schema auth;
      create schema storage;
      create table auth.users (id uuid primary key);
      insert into auth.users values ('${owner}'), ('${friend}'), ('${stranger}');
      create function auth.uid() returns uuid language sql stable as
        $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      grant usage on schema auth, storage to authenticated;
      create table storage.buckets (
        id text primary key, name text, public boolean, file_size_limit int, allowed_mime_types text[]
      );
      create table storage.objects (bucket_id text, name text, primary key(bucket_id, name));
      alter table storage.objects enable row level security;
      grant select, insert, update, delete on storage.objects to authenticated;
    `);
    await db.exec(migration('202612210001_configurations'));
    await db.exec(migration('202612210002_social'));
    const asUser = id => db.exec(`set role authenticated; set request.jwt.claim.sub to '${id}'`);
    const { rows: [bucket] } = await db.query("select * from storage.buckets where id='nuse-avatars'");
    assert.equal(bucket.public, false);
    assert.equal(bucket.file_size_limit, 102400);
    assert.deepEqual(bucket.allowed_mime_types, ['image/webp']);
    const protectedTables = await db.query(`
      select relrowsecurity from pg_class where oid in (
        'public.profiles'::regclass, 'public.pc_builds'::regclass,
        'public.friendships'::regclass, 'public.friend_configuration_shares'::regclass
      )`);
    assert.equal(protectedTables.rows.length,4);
    assert.ok(protectedTables.rows.every(row => row.relrowsecurity));

    for (const [id, handle] of [[owner,'owner'],[friend,'friend'],[stranger,'stranger']]) {
      await asUser(id);
      await db.query('insert into public.profiles (handle,display_name) values ($1,$1)',[handle]);
    }

    await asUser(owner);
    await db.query("insert into public.pc_builds(name,cpu,share_with_friends) values ('Gaming','CPU 1',true),('Work','CPU 2',false)");
    await db.query("insert into storage.objects values ('nuse-avatars',$1)",[`${owner}/avatar.webp`]);
    await assert.rejects(db.query("insert into storage.objects values ('nuse-avatars',$1)",[`${owner}/extra.webp`]), /row-level security/);
    const { rows:[config] } = await db.query(
      "insert into public.configurations (name,selections) values ('Desktop','[\"WPFInstall7zip\"]') returning id");
    const { rows:[request] } = await db.query("select public.nuse_request_friend('friend') as id");
    const accept = async () => (await db.query('select public.nuse_accept_friend($1) as accepted',[request.id])).rows[0].accepted;
    assert.equal(await accept(),false,'a sender cannot accept their own request');
    await assert.rejects(db.query('select public.nuse_share_with_friend($1,$2)',[config.id,friend]), /share_unavailable/);

    await asUser(stranger);
    assert.equal(await accept(),false);
    assert.deepEqual((await db.query('select handle from public.profiles')).rows,[{handle:'stranger'}]);
    await assert.rejects(db.query("insert into storage.objects values ('nuse-avatars',$1)",[`${friend}/avatar.webp`]), /row-level security/);

    await asUser(friend);
    assert.deepEqual((await db.query('select * from public.pc_builds')).rows,[]);
    assert.deepEqual((await db.query('select * from storage.objects')).rows,[]);
    const { rows:[pending] } = await db.query('select * from public.nuse_friend_directory()');
    assert.deepEqual({ handle:pending.handle, accepted:pending.accepted, outgoing:pending.outgoing },
      { handle:'owner', accepted:false, outgoing:false });
    assert.equal(await accept(),true);

    const { rows: visible } = await db.query('select name,cpu from public.pc_builds');
    assert.deepEqual(visible,[{name:'Gaming',cpu:'CPU 1'}]);
    assert.equal((await db.query('select * from storage.objects')).rows.length,1);
    assert.equal((await db.query("delete from storage.objects where bucket_id='nuse-avatars' returning name")).rows.length,0);

    await asUser(owner);
    const { rows:[share] } = await db.query('select public.nuse_share_with_friend($1,$2) as id',[config.id,friend]);
    await asUser(stranger);
    assert.deepEqual((await db.query('select * from public.nuse_open_friend_share($1)',[share.id])).rows,[]);
    await asUser(friend);
    assert.deepEqual((await db.query('select * from public.nuse_open_friend_share($1)',[share.id])).rows,
      [{name:'Desktop',selections:['WPFInstall7zip']}]);
    assert.deepEqual((await db.query('select * from public.configurations')).rows,[]);
    assert.equal((await db.query('select * from public.nuse_friend_share_list()')).rows[0].incoming,true);
    await db.query('delete from public.friendships where id=$1',[request.id]);
    assert.deepEqual((await db.query('select * from public.nuse_open_friend_share($1)',[share.id])).rows,[]);
    assert.deepEqual((await db.query('select * from public.pc_builds')).rows,[]);
    assert.deepEqual((await db.query('select * from storage.objects')).rows,[]);
    await db.exec('reset role; set role anon');
    await assert.rejects(db.query('select * from public.nuse_friend_directory()'), /permission denied/);
  } finally { await db.close(); }
});
