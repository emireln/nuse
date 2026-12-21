import assert from 'node:assert/strict';
import test from 'node:test';
import { chartPaths, createHistory, formatBytes, historyLength } from '../web/monitor-data.js';

test('history stays bounded and preserves unavailable readings', () => {
  const history = createHistory();
  for (let i = 0; i < historyLength + 3; i++) history.push('cpu',i);
  history.push('cpu',null);
  assert.equal(history.get('cpu').length,historyLength);
  assert.equal(history.get('cpu').at(-1),null);
  history.clear();
  assert.deepEqual(history.get('cpu'),[]);
});

test('charts clamp values and leave gaps for missing counters', () => {
  const paths = chartPaths([0,200,null,50],100);
  assert.equal((paths.line.match(/M/g) ?? []).length,2);
  assert.ok(!paths.line.includes('NaN'));
  assert.ok(paths.area.endsWith('Z'));
  assert.deepEqual(chartPaths([null],100),{ line:'', area:'' });
});

test('formats binary capacities and rates without inventing missing values', () => {
  assert.equal(formatBytes(1024,'en'),'1 KiB');
  assert.equal(formatBytes(1536,'pt-BR',true),'1,5 KiB/s');
  assert.equal(formatBytes(null,'en'),'—');
});
