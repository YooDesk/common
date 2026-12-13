import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import {
  decodeControl,
  encodeControl,
  checkControlDirection,
  checkControlBinding,
  StaleControlError,
  MAX_CONTROL_MESSAGE,
} from '../packages/transport/control.js';
import validate, { schemaSHA256 } from '../packages/transport/control-schema.js';
import { parseWireObject } from '../packages/transport/wire-json.js';

test('wire JSON bounds UTF-8 bytes and nesting and compares decoded keys per object', () => {
  const text = '{"name":"\u00e9","items":[{"name":"first"},{"name":"second"}]}';
  assert.deepEqual(parseWireObject(text, text.length + 1, 3), JSON.parse(text));
  assert.throws(() => parseWireObject(text, text.length, 3), /size/);
  assert.throws(() => parseWireObject(text, 1024, 2), /nesting/);
  assert.throws(() => parseWireObject('{"items":[{"name":1,"n\\u0061me":2}]}', 1024, 3), /duplicate/);
  assert.throws(() => parseWireObject('{"items":[[]]}', 1024, 2), /nesting/);
  assert.throws(() => parseWireObject('[]', 1024, 1), /object/);
});

test('browser control validator matches authoritative frozen schema and vectors', async () => {
  const schema = await readFile(new URL('../protocol/control-v2.schema.json', import.meta.url));
  assert.equal(createHash('sha256').update(schema).digest('hex'), schemaSHA256);
  const vectors = JSON.parse(
    await readFile(new URL('../protocol/vectors-v2/control.json', import.meta.url), 'utf8'),
  );
  for (const vector of vectors) {
    if (vector.valid) {
      const message = decodeControl(JSON.stringify(vector.message));
      assert.deepEqual(decodeControl(encodeControl(message)), message, vector.name);
    } else
      assert.throws(() => decodeControl(JSON.stringify(vector.message)), undefined, vector.name);
  }
});

test('compiled dispatch agrees with the original conditionals for every control type', async () => {
  const schema = JSON.parse(
    await readFile(new URL('../protocol/control-v2.schema.json', import.meta.url)),
  );
  const reference = addFormats(new Ajv2020({ strict: false, strictNumbers: true })).compile(schema);
  const expiry = '2026-01-01T00:00:00Z';
  const ice = {
    revision: '1',
    policy_revision: '1',
    expires_at: expiry,
    ice_transport_policy: 'all',
    allow_wss: true,
    ice_servers: [],
  };
  const negotiation = { negotiation_generation: '1' };
  const lease = { grant: 'grant', lease_version: '1', lease_expires_at: expiry };
  const payloads = {
    registered: { device_id: 'd', heartbeat_interval_seconds: 1, device_lease_seconds: 5 },
    heartbeat: {
      applied_network_revision: '',
      network_config_status: 'applied',
      capabilities_revision: '',
    },
    heartbeat_ack: { lease_expires_at: expiry },
    capabilities: { revision: '1', items: [] },
    capabilities_ack: { revision: '1' },
    network_config_changed: { revision: '1' },
    session_open: { grant: 'grant', ice_config: ice, capability: 'desk', target_id: 't' },
    session_accept: { features: [] },
    session_reject: { code: 'denied', message: '' },
    offer: { ...negotiation, sdp: 'offer' },
    answer: { ...negotiation, sdp: 'answer' },
    ice_candidate: { ...negotiation, candidate: null },
    relay_request: negotiation,
    relay_ready: negotiation,
    lease_renew: lease,
    lease_ack: { lease_version: '1', accepted: false, code: 'denied' },
    ice_config_update: { ...negotiation, ice_config: ice },
    session_close: { reason: 'done' },
    session_closed: { reason: 'done' },
    error: { code: 'invalid', message: '', retryable: false },
    lease_update: lease,
  };
  assert.deepEqual(Object.keys(payloads).sort(), [...schema.properties.type.enum].sort());
  for (const [type, payload] of Object.entries(payloads)) {
    const base = { v: 2, request_id: 'r', connection_generation: '1', type, payload };
    assert.ok(reference({ ...base, session_id: 's' }), type);
    for (const tag of [...Object.keys(payloads), 'unknown', null, 1, '__proto__']) {
      for (const session of [
        {},
        { session_id: 's' },
        { session_id: '' },
        { session_id: 'x'.repeat(129) },
      ]) {
        const message = { ...base, type: tag, ...session };
        assert.equal(validate(message), reference(message), `${type} payload as ${tag}`);
      }
    }
  }
});

test('duplicate members, comments, trailing data and oversize are rejected', () => {
  for (const text of [
    '{"v":2,"v":2,"type":"relay_request","request_id":"r","connection_generation":"1","session_id":"s","payload":{"negotiation_generation":"1"}}',
    '{"v":2,"type":"relay_request","request_id":"r","connection_generation":"1","session_id":"s","payload":{"negotiation_generation":"1","negotiation_generation":"2"}}',
    '// comment\n{}',
    '{}{}',
    ' '.repeat(MAX_CONTROL_MESSAGE + 1),
  ])
    assert.throws(() => decodeControl(text));
});

test('control sender and current connection/session/negotiation are independently enforced', () => {
  const message = decodeControl(
    '{"v":2,"type":"relay_request","request_id":"r","connection_generation":"1","session_id":"s","payload":{"negotiation_generation":"2"}}',
  );
  checkControlDirection(message, 'browser');
  assert.throws(() => checkControlDirection(message, 'connector'));
  assert.throws(
    () =>
      checkControlBinding(message, {
        connectionGeneration: '1',
        sessionID: 's',
        negotiationGeneration: '1',
      }),
    StaleControlError,
  );
  assert.throws(
    () =>
      checkControlBinding(message, {
        connectionGeneration: '2',
        sessionID: 's',
        negotiationGeneration: '2',
      }),
    StaleControlError,
  );
  checkControlBinding(message, {
    connectionGeneration: '1',
    sessionID: 's',
    negotiationGeneration: '2',
  });
});
