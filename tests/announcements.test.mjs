import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

const releases = JSON.parse(await readFile(new URL('../announcements.json', import.meta.url), 'utf8'));

test('announcements have ordered versions and valid release dates', () => {
  assert.ok(releases.length);
  let previous;
  for (const release of releases) {
    assert.match(release.version, /^\d+\.\d+\.\d+$/);
    const parts = release.version.split('.').map(Number);
    if (previous) {
      const firstDifference = parts.findIndex((part, index) => part !== previous[index]);
      assert.ok(firstDifference >= 0 && parts[firstDifference] < previous[firstDifference]);
    }
    previous = parts;
    assert.match(release.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(new Date(`${release.date}T00:00:00Z`).toISOString().slice(0, 10), release.date);
  }
});

test('every announcement includes English and Brazilian Portuguese', () => {
  for (const release of releases) {
    assert.ok(Array.isArray(release.items) && release.items.length);
    for (const item of release.items) {
      for (const language of ['en', 'pt']) {
        assert.equal(typeof item[language], 'string');
        assert.ok(item[language].trim());
      }
    }
  }
});
