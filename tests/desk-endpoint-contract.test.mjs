import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';

const schema = JSON.parse(
  await readFile(new URL('../protocol/desk-endpoint-v2.schema.json', import.meta.url), 'utf8'),
);
const validate = new Ajv2020({ strict: true }).compile(schema);
test('desk extension actions retain strict fields and bounded sizes', () => {
  for (const value of [
    { action: 'input.release' },
    { action: 'files.list', path: '' },
    { action: 'files.roots' },
    { action: 'files.create', path: 'new.txt', kind: 'file' },
    { action: 'files.create', path: 'folder', kind: 'directory' },
    { action: 'files.delete', path: 'folder', kind: 'directory' },
    { action: 'files.rename', path: 'folder', name: 'new folder' },
    { action: 'files.list', root_id: 'drive-C', path: '' },
    { action: 'files.list', root_id: 'system', path: 'home' },
    { action: 'files.upload', root_id: 'default', path: 'zero.bin', size: 0 },
    { action: 'files.upload', path: 'zero.bin', size: 0 },
    { action: 'files.download', path: 'file.bin' },
    { action: 'files.download', path: 'file.bin', audit: true },
    { action: 'files.upload', path: 'file.bin', size: 1, audit: false },
    { action: 'files.read', transfer_id: 1, offset: 0 },
    { action: 'files.commit', transfer_id: 1 },
    { action: 'files.cancel', transfer_id: 1 },
    { action: 'privacy.set', enabled: false },
    { action: 'privacy.get' },
    { action: 'chat.read', after: 0 },
    { action: 'chat.audit.start' },
    { action: 'chat.audit.stop' },
    { action: 'chat.send', message_id: '68d98388-24d5-4e29-ad47-8928fa19a6d0', text: '你好' },
  ])
    assert.equal(validate(value), true, JSON.stringify(validate.errors));
  for (const value of [
    { action: 'input.release', down: true },
    { action: 'files.list', path: '', conn: 2 },
    { action: 'files.roots', path: '' },
    { action: 'files.delete', path: '', kind: 'directory' },
    { action: 'files.delete', path: 'a' },
    { action: 'files.create', path: 'a', kind: 'link' },
    { action: 'files.rename', path: 'a', name: '../b' },
    { action: 'files.list', root_id: 'C:\\', path: '' },
    { action: 'files.list', root_id: '../root', path: '' },
    { action: 'files.list', root_id: null, path: '' },
    { action: 'files.upload', path: 'a', size: 1073741825 },
    { action: 'files.upload', path: 'a', size: 1, audit: 1 },
    { action: 'files.download', path: 'a', audit: null },
    { action: 'files.commit', transfer_id: 1, audit: true },
    { action: 'files.upload', path: 'a', size: 1, conflict: 'rename' },
    { action: 'files.write', transfer_id: 1, offset: 0, data: 'YQ==' },
    { action: 'files.read', transfer_id: 1, offset: -1 },
    { action: 'files.cancel', transfer_id: '1' },
    { action: 'privacy.set', enabled: 1 },
    { action: 'chat.read', after: -1 },
    { action: 'chat.audit.start', allow: true },
    { action: 'chat.audit.stop', sender: 'host' },
    { action: 'chat.send', message_id: 'invalid', text: 'a' },
    {
      action: 'chat.send',
      message_id: '68d98388-24d5-4e29-ad47-8928fa19a6d0',
      text: 'a',
      sender: 'host',
    },
    { action: 'clipboard.write', content: { kind: 'text', text: 'wrong route' } },
  ])
    assert.equal(validate(value), false, JSON.stringify(value));
});
