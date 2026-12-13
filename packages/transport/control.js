import { parseWireObject } from './wire-json.js';
import validate from './control-schema.js';

export const MAX_CONTROL_MESSAGE = 64 * 1024;
export class StaleControlError extends Error {}

export function decodeControl(text) {
  const message = parseWireObject(text, MAX_CONTROL_MESSAGE, 32);
  if (!validate(message)) throw new TypeError('control message violates v2 schema');
  return message;
}
export function encodeControl(message) {
  const text = JSON.stringify(message);
  decodeControl(text);
  return text;
}

const directions = {
  connector: new Set([
    'heartbeat',
    'capabilities',
    'session_accept',
    'session_reject',
    'answer',
    'ice_candidate',
    'lease_ack',
    'session_closed',
    'error',
  ]),
  browser: new Set(['offer', 'ice_candidate', 'relay_request', 'session_close', 'error']),
  gateway: new Set([
    'registered',
    'heartbeat_ack',
    'capabilities_ack',
    'network_config_changed',
    'session_open',
    'offer',
    'answer',
    'ice_candidate',
    'relay_ready',
    'lease_renew',
    'ice_config_update',
    'session_close',
    'lease_update',
    'error',
  ]),
};
export function checkControlDirection(message, sender) {
  if (!directions[sender]?.has(message.type))
    throw new TypeError('control sender direction denied');
}
export function checkControlBinding(
  message,
  { connectionGeneration, sessionID, negotiationGeneration },
) {
  if (
    message.connection_generation !== connectionGeneration ||
    message.session_id !== sessionID ||
    (negotiationGeneration !== undefined &&
      message.payload.negotiation_generation !== negotiationGeneration)
  )
    throw new StaleControlError('stale control identity or generation');
}
