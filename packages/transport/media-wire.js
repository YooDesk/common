import { parseWireObject } from './wire-json.js';

// 媒体 v1 边界；payload 保持不透明，不能作为 yamux 的可丢弃字节流。
export const MEDIA_HEADER = 32;
export const MEDIA_FRAGMENT = 4096;
export const MEDIA_FRAME = 32 * 1024 * 1024;
export const MEDIA_FLOWS = 4;
export const MEDIA_TTL = 200;
export const MEDIA_ENVELOPE = 20;
export const MEDIA_WS_PROTOCOL = 'raccess.media-ws.v1';
export const MEDIA_CAP_PROTOCOL = 'raccess.media-cap.v1';

// 恢复配置单独协商，不改变历史 v1 的默认值或二进制布局。
export function mediaProfile(name = 'legacy200') {
  if (name === 'legacy200') return {suffix:'', ttlMs:200, waitMs:0, request:'+media1'};
  if (name === 'recovery400') return {suffix:'.recovery400', ttlMs:400, waitMs:600, request:'+media1.recovery400'};
  throw new TypeError('unknown media recovery profile');
}

const uint = (value, minimum = 0, maximum = 0xffffffff) => Number.isInteger(value) && value >= minimum && value <= maximum;
const nonce = (value) => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value) && !/^0+$/.test(value);
const flagsValid = (flags) => flags === 0 || flags === 1 || flags === 3;

export function flatControl(text) {
  return Object.assign(Object.create(null), parseWireObject(text, 1024, 1));
}

export function decodeMediaControl(text, profile = 'legacy200') {
  return mediaControl(text, 1, mediaProfile(profile).ttlMs, validateMediaDescription);
}

export function mediaControl(text, version, ttlMs, validateFrame) {
  const control = flatControl(text);
  const keys = control.kind === 'hello'
    ? ['kind', 'v', 'peer', 'fragmentBytes', 'frameBytes', 'flows', 'ttlMs']
    : control.kind === 'frame' ? ['kind', 'v', 'peer', 'flow', 'epoch', 'message', 'total', 'flags']
      : ['kind', 'v', 'peer', 'flow', 'nonce'];
  if (version === 2 && control.kind === 'frame') keys.push('required');
  if (Object.keys(control).length !== keys.length || !keys.every((key) => Object.hasOwn(control, key)) ||
      control.v !== version || !nonce(control.peer)) throw new TypeError('media control fields');
  if (control.kind === 'hello') {
    if (control.fragmentBytes !== MEDIA_FRAGMENT || control.frameBytes !== MEDIA_FRAME ||
        control.flows !== MEDIA_FLOWS || control.ttlMs !== ttlMs) throw new TypeError('media profile invalid');
  } else if (control.kind === 'frame') {
    if (typeof control.message !== 'string' || !/^[1-9][0-9]{0,19}$/.test(control.message))
      throw new TypeError('media announcement invalid');
    validateFrame({...control, message: BigInt(control.message)});
  } else if (!['bind', 'ready'].includes(control.kind) || !uint(control.flow, 1) || !nonce(control.nonce)) {
    throw new TypeError('media binding invalid');
  }
  return control;
}

export function encodeMediaControl(value, profile = 'legacy200') {
  const text = JSON.stringify(value);
  decodeMediaControl(text, profile);
  return text;
}

export function validateMediaDescription(frame) {
  if (!uint(frame.flow, 1) || !uint(frame.epoch, 1) || typeof frame.message !== 'bigint' || frame.message < 1n ||
      frame.message > 0xffffffffffffffffn || !uint(frame.total, 1, MEDIA_FRAME) || !flagsValid(frame.flags))
    throw new TypeError('media message invalid');
}

export function fragmentCodec(version, validate) {
  const dependent = version === 2;
  const header = dependent ? 40 : MEDIA_HEADER;
  const magic = dependent ? 50 : 49;
  const tail = header - 12;
  function check(frame) {
    validate(frame);
    if (!uint(frame.offset) || !(frame.data instanceof Uint8Array) || !frame.data.length ||
        frame.data.length > MEDIA_FRAGMENT || frame.offset + frame.data.length > frame.total)
      throw new TypeError(dependent ? 'v2 fragment range' : 'media fragment invalid');
  }
  function decode(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length <= header || bytes.length > header + MEDIA_FRAGMENT ||
        bytes[0] !== 89 || bytes[1] !== 68 || bytes[2] !== 77 || bytes[3] !== magic ||
        bytes[header - 3] || bytes[header - 2] || bytes[header - 1])
      throw new TypeError(dependent ? 'v2 fragment header' : 'media fragment header');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const frame = {flow: view.getUint32(4), epoch: view.getUint32(8), message: view.getBigUint64(12)};
    if (dependent) frame.required = view.getBigUint64(20);
    frame.total = view.getUint32(tail);
    frame.offset = view.getUint32(tail + 4);
    frame.flags = bytes[header - 4];
    frame.data = bytes.subarray(header);
    check(frame);
    return frame;
  }
  function encode(frame) {
    check(frame);
    const bytes = new Uint8Array(header + frame.data.length);
    const view = new DataView(bytes.buffer);
    bytes.set([89, 68, 77, magic]);
    view.setUint32(4, frame.flow); view.setUint32(8, frame.epoch); view.setBigUint64(12, frame.message);
    if (dependent) view.setBigUint64(20, frame.required);
    view.setUint32(tail, frame.total); view.setUint32(tail + 4, frame.offset);
    bytes[header - 4] = frame.flags;
    bytes.set(frame.data, header);
    return bytes;
  }
  return {encode, decode};
}

export const {encode: encodeMediaFragment, decode: decodeMediaFragment} = fragmentCodec(1, validateMediaDescription);

export function decodeMediaEnvelope(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length <= MEDIA_ENVELOPE || bytes.length > MEDIA_FRAME ||
      bytes[0] !== 89 || bytes[1] !== 77 || bytes[2] !== 87 || bytes[3] !== 49 || bytes[5] || bytes[6] || bytes[7])
    throw new TypeError('media envelope header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = bytes[4], epoch = view.getUint32(8), createdAtMs = view.getBigUint64(12);
  if (!((flags === 4 && epoch === 0 && createdAtMs === 0n) ||
        (flagsValid(flags) && epoch !== 0 && createdAtMs !== 0n))) throw new TypeError('media envelope class');
  return { flags, epoch, createdAtMs, data: bytes.subarray(MEDIA_ENVELOPE) };
}

// 完整媒体 WS 使用独立边界校验，不能喂给仍有半帧状态的可靠 WS parser。
export function decodeMediaWsFrame(bytes) {
  return decodeMediaEnvelope(mediaWsPayload(bytes, MEDIA_ENVELOPE));
}

export function mediaWsPayload(bytes, envelopeSize) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 2 || bytes[0] !== 0x82 || bytes[1] & 0x80)
    throw new TypeError('media websocket profile');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let header = 2, length = bytes[1];
  if (length === 126) {
    if (bytes.length < 4) throw new TypeError('media websocket header truncated');
    header = 4; length = view.getUint16(2);
    if (length < 126) throw new TypeError('media websocket noncanonical length');
  } else if (length === 127) {
    if (bytes.length < 10) throw new TypeError('media websocket header truncated');
    header = 10;
    const wide = view.getBigUint64(2);
    if (wide < 65536n || wide > BigInt(MEDIA_FRAME - header)) throw new TypeError('media websocket length budget');
    length = Number(wide);
  }
  if (length <= envelopeSize || header + length > MEDIA_FRAME || bytes.length !== header + length)
    throw new TypeError('media websocket frame boundary');
  return bytes.subarray(header);
}
