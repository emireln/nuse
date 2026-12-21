import assert from 'node:assert/strict';
import test from 'node:test';
import { readAssistantFile } from '../web/assistant-files.js';

test('reads a selected text file without exposing its local path', async () => {
  assert.deepEqual(await readAssistantFile(new File(['x,y\n1,2'],'metrics.csv')),{
    kind:'text', name:'metrics.csv', text:'x,y\n1,2',
  });
});

test('accepts UTF-16 Windows logs and rejects binaries and oversized attachments', async () => {
  const utf16 = new Uint8Array([255,254,65,0,66,0]);
  assert.equal((await readAssistantFile(new File([utf16],'diagnostic.log'))).text,'AB');
  await assert.rejects(readAssistantFile(new File([new Uint8Array([0,1,2])],'binary.txt')),/aiFileType/);
  await assert.rejects(readAssistantFile(new File(['x'.repeat(32769)],'huge.txt')),/aiFileSize/);
  await assert.rejects(readAssistantFile(new File(['a'],'unsupported.exe')),/aiFileType/);
});
