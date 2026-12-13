import { parseWireObject } from './wire-json.js';
import {flatControl, fragmentCodec, mediaControl, MEDIA_TTL, mediaWsPayload, MEDIA_FRAME as MAX} from './media-wire.js';

// Unadvertised dependency-v2 candidate. Do not reinterpret v1 ordinary pictures.
const U64=0xffffffffffffffffn;
const uint=(n,min=0,max=0xffffffff)=>Number.isInteger(n)&&n>=min&&n<=max;
function description(d) {
  if(!uint(d.epoch,1)||typeof d.message!=='bigint'||d.message<1n||d.message>U64||
    typeof d.required!=='bigint'||d.required<0n||d.required>U64||
    !(d.flags===3?d.required===0n:(d.flags===0||d.flags===1)&&d.required>0n&&d.required<d.message))
    throw new TypeError('v2 picture dependency');
}
export const {encode: encodeFragmentV2, decode: decodeFragmentV2} = fragmentCodec(2, frame => {
  description(frame);
  if (!uint(frame.flow, 1) || !uint(frame.total, 1, MAX)) throw new TypeError('v2 fragment range');
});
export function decodeEnvelopeV2(bytes) {
  if(!(bytes instanceof Uint8Array)||bytes.length<=36||bytes.length>MAX-10||
    bytes[0]!==89||bytes[1]!==77||bytes[2]!==87||bytes[3]!==50||bytes[5]||bytes[6]||bytes[7])
    throw new TypeError('v2 envelope header');
  const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const f={flags:bytes[4],epoch:v.getUint32(8),message:v.getBigUint64(12),required:v.getBigUint64(20),
    createdAtMs:v.getBigUint64(28),data:bytes.subarray(36)};
  if(f.flags===4){
    if(f.epoch||f.message||f.required||f.createdAtMs)throw new TypeError('v2 reliable metadata');
  }else{description(f);if(f.createdAtMs===0n)throw new TypeError('v2 creation time');}
  return f;
}
export class SenderV2 {
  constructor(){this.epoch=0;this.message=0n;this.required=0n;}
  accept(d){
    description(d);
    if(d.message!==this.message+1n||(d.flags===3?d.epoch!==this.epoch+1:
      !this.epoch||d.epoch!==this.epoch||d.required!==this.required))throw new TypeError('v2 required chain');
    this.epoch=d.epoch;this.message=d.message;if(d.flags&1)this.required=d.message;
  }
}
function decimal(text) {
  if(typeof text!=='string'||!/^[1-9][0-9]{0,19}$/.test(text)||BigInt(text)>U64)throw new TypeError('v2 positive decimal');
  return BigInt(text);
}
export function decodeDropReceiptV2(text) {
  const values = Object.assign(Object.create(null), parseWireObject(text, 1024, 2));
  if(Object.keys(values).length!==4||!['type','v','media_epoch','messages'].every(k=>Object.hasOwn(values,k))||
    values.type!=='media_drop'||values.v!==2||!uint(values.media_epoch,1)||!Array.isArray(values.messages)||
    !values.messages.length||values.messages.length>16)throw new TypeError('v2 receipt shape');
  let previous=0n;for(const id of values.messages){const n=decimal(id);if(n<=previous)throw new TypeError('v2 receipt order');previous=n;}
  return values;
}

export function validateDescriptionV2(d) {
  description(d);
  if (!uint(d.flow,1) || !uint(d.total,1,MAX)) throw new TypeError('v2 description range');
  return d;
}

export const RESET_FENCE_PROTOCOL = 'raccess.media-reset-fence.v1';
export function decodeResetFenceV1(text) {
  const c = flatControl(text), keys = ['type','v','fence','media_epoch'];
  if (Object.keys(c).length !== keys.length || !keys.every(k => Object.hasOwn(c,k)) ||
      c.type !== 'video_reset_fence' || c.v !== 1 || !uint(c.fence,1) || !uint(c.media_epoch,1))
    throw new TypeError('media reset fence fields');
  return c;
}

export function decodeControlV2(text) {
  return mediaControl(text, 2, MEDIA_TTL, frame => {
    if (typeof frame.required !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(frame.required))
      throw new TypeError('v2 required decimal');
    frame.required = BigInt(frame.required);
    validateDescriptionV2(frame);
  });
}
export function encodeControlV2(value) {
  const text = JSON.stringify(value);
  decodeControlV2(text);
  return text;
}

export function decodeWsFrameV2(bytes) {
  return decodeEnvelopeV2(mediaWsPayload(bytes, 36));
}
