import assert from 'node:assert/strict';
import test from 'node:test';
import { readSelections, applyFilters } from '../web/configs.js';

test('imports current and legacy configurations without executing anything', () => {
  const allowed = new Set(['WPFInstalla', 'WPFTweaksB']);
  assert.deepEqual(readSelections(['WPFInstalla','WPFInstalla'], allowed), ['WPFInstalla']);
  assert.deepEqual(readSelections({ Install: { url:'ignored' }, WPFInstall:'WPFInstalla', WPFTweaks:['WPFTweaksB'] }, allowed),
    ['WPFInstalla','WPFTweaksB']);
  assert.deepEqual(readSelections({ selections:['WPFTweaksB'] }, allowed), ['WPFTweaksB']);
  assert.throws(() => readSelections({ selections:[{ command:'anything' }] }, allowed), /importInvalid/);
  assert.throws(() => readSelections(['WPFTweaksUnknown'], allowed), /importInvalid/);
});
test('matches localized names and package IDs in the open category', () => {
  const items = [
    { title:'Registry Backup', winget:'Example.Backup', section:'features', category:'Features' },
    { title:'Other', section:'tweaks', category:'Features' },
  ];
  assert.deepEqual(applyFilters(items,'features','Features','registro backup', () => 'Backup do Registro'), [items[0]]);
  assert.deepEqual(applyFilters(items,'features','','example.backup', item => item.title), [items[0]]);
});
