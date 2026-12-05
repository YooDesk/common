import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signalSubprotocols, relaySubprotocols } from '../packages/transport/protocols.js';

test('signal and relay handshakes bind canonical negotiation generations', () => {
  assert.deepEqual(signalSubprotocols('2'), ['raccess.signal.v2', 'raccess.negotiation.2']);
  assert.deepEqual(relaySubprotocols('3'), ['raccess.relay.v2', 'raccess.negotiation.3']);
  for (const value of ['0', '01', '', 2, '1'.repeat(21)]) {
    assert.throws(() => signalSubprotocols(value), /generation/);
    assert.throws(() => relaySubprotocols(value), /generation/);
  }
});
