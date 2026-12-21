import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

const json = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));
const { items, presets } = await json('../catalog/windows.json');
const translations = await json('../web/catalog.pt-BR.json');

test('the standalone Windows catalog has named, unique entries with compatible preset IDs', () => {
  const ids = new Set();
  for (const item of items) {
    assert.match(item.id, /^[\w-]+$/);
    assert.ok(!ids.has(item.id), item.id);
    ids.add(item.id);
    assert.ok(item.title?.trim(), item.id);
    assert.ok(item.category?.trim(), item.id);
    if (!['apps', 'appx'].includes(item.section)) assert.ok(translations[item.id]?.trim(), item.id);
    assert.ok(item.winget || item.choco || item.package || item.registry?.length || item.features?.length
      || item.services?.length || item.operation || item.panel, item.id);
  }
  for (const idsInPreset of Object.values(presets)) {
    for (const id of idsInPreset) assert.ok(ids.has(id), id);
  }
});

test('the installer builds without generating or bundling a WinUtil executable', async () => {
  const config = await json('../src-tauri/tauri.conf.json');
  assert.equal(config.build.beforeBuildCommand, 'npm run build');
  assert.equal(config.build.beforeDevCommand, 'npm run dev');
  assert.ok(Object.keys(config.bundle.resources).every(path => !path.startsWith('../vendor/')));
  assert.ok(Object.values(config.bundle.resources).every(path => !path.endsWith('.ps1')));
});
