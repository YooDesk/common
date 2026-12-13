import { visit } from 'jsonc-parser';

const encoder = new TextEncoder();

export function parseWireObject(text, maxBytes, maxDepth) {
  if (typeof text !== 'string' || !text.length || text.length > maxBytes || encoder.encode(text).length > maxBytes)
    throw new TypeError('control message size limit');
  const stack = [];
  const enter = keys => {
    if (stack.length >= maxDepth) throw new TypeError('control JSON nesting limit');
    stack.push(keys);
  };
  const leave = () => { stack.pop(); };
  visit(text, {
    onObjectBegin: () => enter(new Set()),
    onArrayBegin: () => enter(null),
    onObjectProperty(key) {
      const keys = stack.at(-1);
      if (keys.has(key)) throw new TypeError('duplicate control JSON member');
      keys.add(key);
    },
    onObjectEnd: leave,
    onArrayEnd: leave,
    onError() { throw new TypeError('invalid control JSON'); },
  }, { disallowComments: true, allowTrailingComma: false, allowEmptyContent: false });
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('control object required');
  return value;
}
