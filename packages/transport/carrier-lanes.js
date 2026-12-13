// Unadvertised carrier-lanes.v1 boundary. No authorization or peer is created here.
import { parseWireObject } from './wire-json.js';

export const CARRIER_LANES_PROTOCOL='raccess.carrier-lanes.v1';
export const CARRIER_LANES_CAPABILITY='carrier-lanes.v1';
export const MAX_LANE_BINDING=512;
const roles=['interactive','bulk','media'],kinds=['bind','bound'];
const fields=['protocol','kind','role','generation'];

function validate(binding){
  if(!binding||typeof binding!=='object'||Array.isArray(binding)||
    Object.keys(binding).length!==4||!fields.every(key=>Object.hasOwn(binding,key))||
    binding.protocol!==CARRIER_LANES_PROTOCOL||!roles.includes(binding.role)||!kinds.includes(binding.kind)||
    typeof binding.generation!=='string'||!/^[1-9][0-9]{0,19}$/.test(binding.generation)||
    BigInt(binding.generation)>0xffffffffffffffffn)throw new TypeError('carrier lane binding invalid');
  return binding;
}

export function decodeLaneBinding(text){
  return validate(parseWireObject(text, MAX_LANE_BINDING, 1));
}

export function encodeLaneBinding(binding){return JSON.stringify(validate(binding));}

export function checkLaneBinding(binding,{kind,role,generation}){
  validate(binding);
  if(binding.kind!==kind||binding.role!==role||binding.generation!==generation)
    throw new TypeError('carrier lane scope mismatch');
}

export function checkLaneChannel(binding,channel){
  validate(binding);
  if(channel.label!==`${CARRIER_LANES_PROTOCOL}:${binding.role}`||channel.protocol!==CARRIER_LANES_PROTOCOL||
    channel.ordered!==true||channel.maxPacketLifeTime!==null||channel.maxRetransmits!==null)
    throw new TypeError('carrier lane bootstrap channel');
}
