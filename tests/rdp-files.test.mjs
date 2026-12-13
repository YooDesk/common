import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
const browser = (await readFile(new URL('../packages/viewer/browser.js', import.meta.url), 'utf8')).replaceAll('export ', '');
const source = (await readFile(process.env.RDP_FILES_SOURCE || new URL('../packages/viewer/rdp-files.js', import.meta.url), 'utf8'))
  .replace(/^import .*\r?\n/gm, '')
  .replace('export function rdpFiles', 'function rdpFiles');
function fixture() {
  const nodes = new Map(),
    sent = [],
    state = { enabled: true, session: {}, blob: null, local: 'initial text' };
  const settleTimers = new Map();
  function node() {
    return {
      hidden: false,
      files: [],
      value: '',
      children: [],
      append(...items) {
        this.children.push(...items);
      },
      replaceChildren(...items) {
        this.children = items;
      },
      click() {
        this.onclick?.();
      },
    };
  }
  const get = (id) => {
    if (!nodes.has(id)) nodes.set(id, node());
    return nodes.get(id);
  };
  state.session.invokeExtension = (ext) => sent.push(ext);
  class Extension {
    constructor(name, value) {
      this.name = name;
      this.value = value;
    }
  }
  const context = vm.createContext({
    $: get,
    document: { createElement: node },
    window: {},
    URL: {
      createObjectURL: (blob) => {
        state.blob = blob;
        return 'blob:test';
      },
      revokeObjectURL() {},
    },
    Blob,
    Uint8Array,
    DataView,
    BigInt,
    Date,
    setTimeout: (callback, ms) => {
      if (ms !== 6000) return setTimeout(callback, ms);
      const id = Symbol();
      settleTimers.set(id, callback);
      return id;
    },
    clearTimeout: (id) => {
      if (typeof id === 'symbol') settleTimers.delete(id);
      else clearTimeout(id);
    },
    Map,
    Error,
    Number,
    Promise,
  });
  vm.runInContext(browser + source + '\nglobalThis.create=rdpFiles;', context);
  const files = context.create({
    session: () => state.session,
    engine: () => ({ Extension }),
    enabled: () => state.enabled,
    report: () => {},
    publish: (send,valid) => Promise.resolve().then(() => {
      if (!valid()) throw Error('offer superseded');
      send();
    }),
    readLocal: () => Promise.resolve(state.local),
    pasteAction: () => { state.pastes = (state.pastes || 0) + 1; },
  });
  const settle = () => {
    const pending = [...settleTimers.values()];
    settleTimers.clear();
    pending.forEach(callback => callback());
  };
  return { state, files, sent, get, settle };
}
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
test('file format acknowledgement does not immediately enable keyboard paste', async () => {
  const {state,files,sent,get,settle} = fixture();
  get('rdp-file-upload').files = [new File(['content'],'test.txt')];
  get('rdp-file-upload').onchange();
  await turn();
  assert.equal(get('rdp-file-paste').disabled,true);
  get('rdp-file-paste').click();
  assert.equal(state.pastes,undefined);
  await files.requestUpload({streamId:1,index:0,flags:1,position:0,size:8});
  assert.equal(sent.at(-1).value.is_error,false,'native paste may already request file data');
  settle();
  assert.equal(get('rdp-file-paste').disabled,false);
  get('rdp-file-paste').click();
  assert.equal(state.pastes,1);
});
test('resetting a file offer cancels its pending paste readiness', async () => {
  const {files,get,settle} = fixture();
  get('rdp-file-upload').files = [new File(['content'],'old.txt')];
  get('rdp-file-upload').onchange();
  await turn();
  files.reset();
  settle();
  assert.equal(get('rdp-file-paste').disabled,true);
});
test('an invalid or empty new selection cannot paste the previous files', async () => {
  const { files, get } = fixture();
  for (const selection of [[new File(['bad'], 'bad:name.txt')], []]) {
    get('rdp-file-upload').files = [new File(['good'], 'good.txt')];
    get('rdp-file-upload').onchange();
    await turn();
    assert.equal(files.holdsClipboard(), true);
    get('rdp-file-upload').files = selection;
    get('rdp-file-upload').onchange();
    assert.equal(files.holdsClipboard(), false);
    assert.equal(get('rdp-file-paste').disabled, true);
  }
});
test('a new local text copy releases file clipboard mode before ordinary paste', async () => {
  const { state, files, get } = fixture();
  get('rdp-file-upload').files = [new File(['data'], 'upload.txt')];
  get('rdp-file-upload').onchange();
  await turn();
  assert.equal(files.holdsClipboard(), true);
  state.local = 'new text';
  let pasted = false;
  await files.paste(
    () => assert.fail('must not paste the previous file'),
    () => {
      pasted = true;
    },
  );
  assert.equal(files.holdsClipboard(), false);
  assert.equal(pasted, true);
});
test('an explicit file paste never falls back after the selected file is invalidated', async () => {
  const {state,files,get,settle}=fixture();
  get('rdp-file-upload').files=[new File(['data'],'upload.txt')];
  get('rdp-file-upload').onchange();
  await turn();
  settle();
  state.local='changed clipboard';
  await files.paste(()=>assert.fail('stale file must not paste'),
    ()=>assert.fail('file button must not paste text'),{uploadOnly:true});
  assert.equal(get('rdp-file-paste').disabled,true);
});
test('upload serves bounded slices from the locked file selection, and rejects oversized requests', async () => {
  const { files, sent, get } = fixture();
  const first = new File([new Uint8Array([1, 2, 3, 4, 5])], 'first.bin');
  get('rdp-file-upload').files = [first];
  get('rdp-file-upload').onchange();
  await turn();
  files.lock(9);
  get('rdp-file-upload').files = [new File([new Uint8Array([7, 8])], 'second.bin')];
  get('rdp-file-upload').onchange();
  await turn();
  await files.requestUpload({ streamId: 1, dataId: 9, index: 0, flags: 2, position: 1, size: 3 });
  assert.deepEqual([...sent.at(-1).value.data], [2, 3, 4]);
  await files.requestUpload({ streamId: 2, index: 0, flags: 2, position: 0, size: 1048577 });
  assert.equal(sent.at(-1).value.is_error, true);
  await files.requestUpload({ streamId: 3, index: 0, flags: 1, position: 0, size: 0 });
  assert.equal(new DataView(sent.at(-1).value.data.buffer).getBigUint64(0, true), 2n);
  files.reset();
  await files.requestUpload({ streamId: 4, index: 0, flags: 2, position: 0, size: 2 });
  assert.equal(sent.at(-1).value.is_error, true);
});
test('download requests sequential bounded chunks and preserves the complete bytes', async () => {
  const { state, files, sent, get } = fixture();
  const data = Uint8Array.from({ length: 70003 }, (_, i) => (i * 31) % 256);
  files.available([{ name: '../safe.bin', size: data.length, isDirectory: false }], 7);
  get('rdp-remote-files').children[0].children[1].click();
  for (let n = 0; n < 10 && !state.blob; n++) {
    await turn();
    const next = sent.filter((item) => item.name === 'request_file_contents').at(-1);
    if (next) {
      assert.ok(next.value.size <= 65536);
      files.response({
        streamId: next.value.stream_id,
        isError: false,
        data: data.slice(next.value.position, next.value.position + next.value.size),
      });
      if (n === 0)
        files.available([{ name: 'new-clipboard.bin', size: data.length, isDirectory: false }], 9);
    }
  }
  assert.ok(state.blob);
  assert.deepEqual(new Uint8Array(await state.blob.arrayBuffer()), data);
  assert.equal(sent.filter((item) => item.name === 'request_file_contents').length, 2);
  assert.deepEqual(
    sent
      .filter((item) => item.name === 'request_file_contents')
      .map((item) => item.value.clip_data_id),
    [7, 7],
  );
});
test('cancellation rejects a pending download and readonly prevents uploads', async () => {
  const { state, files, sent, get } = fixture();
  files.available([{ name: 'cancel.bin', size: 70000, isDirectory: false }]);
  get('rdp-remote-files').children[0].children[1].click();
  await turn();
  files.reset();
  await turn();
  assert.equal(state.blob, null);
  state.enabled = false;
  get('rdp-file-upload').files = [new File(['data'], 'blocked.txt')];
  get('rdp-file-upload').onchange();
  assert.equal(sent.filter((item) => item.name === 'initiate_file_copy').length, 0);
});
test('expired download replies cannot complete a new clipboard transfer', async () => {
  const { files, sent, get, state } = fixture();
  function start(id) {
    files.available([{ name: 'file.bin', size: 1, isDirectory: false }], id);
    get('rdp-remote-files').children[0].children[1].click();
    return sent.at(-1).value.stream_id;
  }
  const old = start(1);
  files.expired([1]);
  await turn();
  assert.equal(state.blob, null);
  const current = start(2);
  assert.notEqual(current, old);
  files.response({ streamId: old, data: [1] });
  files.response({ streamId: current, data: [2] });
  await turn();
  assert.deepEqual([...new Uint8Array(await state.blob.arrayBuffer())], [2]);
});
