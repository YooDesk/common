import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
const source = await readFile(
  new URL('../packages/desk/desk-files.js', import.meta.url),
  'utf8',
);
export const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
export async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail('file controller condition did not settle');
}
export function file(name = 'a.bin', size = 1) {
  return {
    name,
    size,
    slice(start, end) {
      return { arrayBuffer: async () => new Uint8Array(Math.min(size, end) - start).buffer };
    },
  };
}
class Element {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.handlers = {};
    this.attributes = {};
    this.dataset = {};
    this.value = '';
    this.textContent = '';
    this.files = [];
    this.hidden = false;
    this.classList = { add() {}, remove() {}, toggle() {} };
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    this.children = nodes;
  }
  setAttribute(key, value) {
    this.attributes[key] = value;
  }
  removeAttribute(key) {
    delete this.attributes[key];
  }
  addEventListener(event, handler) {
    this.handlers[event] = handler;
  }
  contains(node) {
    return this.children.includes(node);
  }
  click() {
    return this.handlers.click?.();
  }
  querySelectorAll(tag) {
    return this.children.flatMap((child) => [
      ...(child.tagName === tag.toUpperCase() ? [child] : []),
      ...child.querySelectorAll(tag),
    ]);
  }
  get lastChild() {
    return this.children.at(-1);
  }
  close() {
    this.open = false;
  }
  showModal() {
    this.open = true;
  }
  focus() {}
  setSelectionRange(start, end) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
}
export function harness(handler, { fileStreams = false } = {}) {
  const elements = new Map();
  const el = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  el('file-panel').hidden = true;
  const state = { sessionId: 's', readonly: false, inputVersion: 0, modePending: false };
  const calls = [];
  const window = {};
  const context = vm.createContext({
    window,
    document: { documentElement: {dataset: {productId: 'fixture-brand'}}, getElementById: el, createElement: (tag) => new Element(tag) },
    performance,
    Uint8Array,
    Blob,
    AbortController,
    btoa,
    atob,
    URL,
    setTimeout: () => 1,
    clearTimeout() {},
  });
  vm.runInContext(source, context);
  const controller = window['fixture-brand-desk-files']({
    api: '/desk',
    state,
    fileStreams,
    request: async (method, url, body, signal, binaryResponse, uploadId) => {
      // Legacy controller scenarios now model one binary upload transaction;
      // explicit raw-body cases retain the actual File and upload ID below.
      if (uploadId !== undefined && !fileStreams) {
        body = {action: 'files.stream', transfer_id: uploadId, offset: 0, bytes: body.size, stream_body: body};
      }
      calls.push({ url, ...body });
      if (body.action === 'files.list')
        return (
          (await handler?.(body)) || { root: '/test', path: '/test', platform: 'unix', entries: [] }
        );
      return handler(body, { signal, binaryResponse, uploadId });
    },
  });
  controller.applyCapabilities({ file_transfer: true });
  return {
    controller,
    calls,
    state,
    el,
    window,
    crumb(path) {
      return el('file-path').children.find(
        (node) => node.attributes['aria-label'] === `转到 ${path}`,
      );
    },
    upload(...files) {
      el('file-upload').files = files;
      el('file-upload').handlers.change();
    },
    rows() {
      return el('file-tasks').children;
    },
    action(label) {
      return el('file-tasks')
        .children.flatMap((row) => row.children)
        .find((node) => node.attributes['aria-label'] === label);
    },
  };
}
