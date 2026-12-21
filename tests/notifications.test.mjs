import assert from 'node:assert/strict';
import test from 'node:test';
import { createNotificationStore } from '../web/notifications.js';

const keys = new Set(['saved','done','cloudError']);
function setup() {
  const data = new Map();
  const storage = { getItem:key => data.get(key) ?? null, setItem:(key,value) => data.set(key,value) };
  let time = 100000, number = 0;
  const options = { now:() => time, id:() => `id-${++number}` };
  return { storage, options, advance:ms => { time += ms; }, store:createNotificationStore(storage,keys,options) };
}

test('read state and destinations persist across restarts', () => {
  const { storage, options, store } = setup();
  const first = store.add('saved','configs','success');
  const second = store.add('cloudError','settings','error');
  assert.equal(store.unread(),2);
  store.mark(first.id,true);
  const restored = createNotificationStore(storage,keys,options);
  assert.equal(restored.unread(),1);
  assert.equal(restored.get(first.id).target,'configs');
  restored.markAll();
  restored.mark(second.id,false);
  assert.equal(createNotificationStore(storage,keys,options).unread(),1);
});

test('repeated unread notices are grouped, bounded and reject unknown data', () => {
  const { store, advance } = setup();
  const first = store.add('done','apps');
  assert.equal(store.add('done','apps').id,first.id);
  advance(60001);
  assert.notEqual(store.add('done','apps').id,first.id);
  assert.equal(store.add('unknown','apps'),null);
  assert.equal(store.add('done','unknown'),null);
  for (let i = 0; i < 210; i++) { advance(60001); store.add('done','apps'); }
  assert.equal(store.list().length,200);
});

test('invalid persisted records are ignored', () => {
  const { storage, options } = setup();
  storage.setItem('nuse.notifications.v1',JSON.stringify([{ id:'x', key:'saved', target:'bad', time:1, kind:'info', read:false }]));
  assert.deepEqual(createNotificationStore(storage,keys,options).list(),[]);
});
