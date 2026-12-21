import assert from 'node:assert/strict';
import test from 'node:test';
import { authenticate, validateCredentials, signOutLocally } from '../web/credentials.js';

test('sign-out removes only the local auth entries even when revocation fails', async () => {
  const entries = new Map([
    ['nuse.auth','session'], ['nuse.auth-user','user'], ['nuse.auth-code-verifier','verifier'],
    ['nuse.sidebar','hidden'], ['nuse.configs','config'],
  ]);
  const storage = {
    get length() { return entries.size; },
    key: index => [...entries.keys()][index],
    removeItem: key => entries.delete(key),
  };
  let options;
  await signOutLocally({ signOut: async value => { options = value; throw new Error('offline'); } },storage);
  assert.deepEqual(options,{ scope:'local' });
  assert.deepEqual([...entries.keys()],['nuse.sidebar','nuse.configs']);
});

test('signup rejects a mismatch and preserves password whitespace', () => {
  const form = new FormData();
  form.set('email',' person@example.test ');
  form.set('password',' example-pass ');
  form.set('confirmPassword','unmatched');
  assert.deepEqual(validateCredentials(form,true),{ error:'passwordMismatch' });
  form.set('confirmPassword',' example-pass ');
  assert.deepEqual(validateCredentials(form,true), {
    credentials:{ email:'person@example.test', password:' example-pass ' },
  });
});

test('sign-in and signup apply the session returned by Supabase', async () => {
  const credentials = { email:'person@example.test',password:'example-pass' };
  const session = { user:{ id:'member' } };
  const calls = [];
  const auth = {
    signUp: payload => { calls.push(['create',payload]); return { data:{session} }; },
    signInWithPassword: payload => { calls.push(['login',payload]); return { data:{session} }; },
  };
  assert.deepEqual(await authenticate(auth,'signUp',credentials),{session});
  assert.deepEqual(await authenticate(auth,'signIn',credentials),{session});
  assert.deepEqual(calls,[['create',credentials],['login',credentials]]);
});

test('a missing session, an existing account, and bad credentials are distinct', async () => {
  const credentials = {};
  const auth = {
    signUp: () => ({ data:{ user:{ identities:[{}] },session:null } }),
    signInWithPassword: () => ({ error:{ code:'invalid_credentials' } }),
  };
  assert.deepEqual(await authenticate(auth,'signUp',credentials),{ error:'confirmAccountEmail' });
  assert.deepEqual(await authenticate({ signUp:() => ({data:{user:{identities:[]},session:null}}) },'signUp',credentials),
    { error:'accountExists' });
  assert.deepEqual(await authenticate(auth,'signIn',credentials),{ error:'invalid_credentials' });
});
