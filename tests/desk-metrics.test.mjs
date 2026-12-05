import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';

const require = createRequire(import.meta.url);
const {BoundedRelayIDs, installDeskMetrics} = require('../../scripts/desk_accept_metrics.cjs');

class FakePeer extends EventTarget {
  constructor(configuration = {}) {
    super();
    this.configuration = {iceServers: configuration.iceServers || []};
    this.connectionState = 'new';
    this.iceConnectionState = 'new';
    this.signalingState = 'stable';
    this.stats = new Map();
  }
  getConfiguration() { return this.configuration; }
  getStats() { return Promise.resolve(this.stats); }
  createDataChannel() { return {readyState: 'open'}; }
  close() {
    this.connectionState = 'closed';
    this.dispatchEvent(new Event('connectionstatechange'));
  }
}

function fixture(extra = {}) {
  const scope = {document: {documentElement: {dataset: {productId: 'fixture-brand'}}}, RTCPeerConnection: FakePeer, Event, console: {log() {}}, ...extra};
  runInNewContext(`(${installDeskMetrics.toString()})()`, scope);
  return scope;
}

function selectPair(peer, local, remote) {
  peer.connectionState = 'connected';
  peer.stats = new Map([
    ['transport', {selectedCandidatePairId: 'pair'}],
    ['pair', {localCandidateId: 'local', remoteCandidateId: 'remote'}],
    ['local', {candidateType: local}],
    ['remote', {candidateType: remote}],
  ]);
  peer.dispatchEvent(new Event('connectionstatechange'));
}

test('Desk metrics release closed peers and keep only bounded scalar history', () => {
  const scope = fixture();
  for (let index = 0; index < 1000; index++) {
    const peer = new scope.RTCPeerConnection();
    peer.unrelated = {peer};
    peer.close();
    peer.close();
  }
  assert.equal(scope.peers.length, 0);
  assert.equal(scope.qaPeerSequence, 1000);
  assert.equal(scope.qaDeskMetrics.retention().recentPeerSamples, 16);
  const samples = scope.qaDeskMetrics.peerSamplesAfter(0);
  assert.equal(samples.length, 16);
  assert.ok(samples.every(sample => !(sample instanceof FakePeer) && !('unrelated' in sample)));
  assert.doesNotThrow(() => JSON.stringify(samples));
});

test('Desk peer recovery is tracked and active peer overflow fails instead of retaining more', () => {
  const scope = fixture();
  const peer = new scope.RTCPeerConnection();
  peer.connectionState = 'failed';
  peer.dispatchEvent(new Event('connectionstatechange'));
  assert.equal(scope.peers.length, 0);
  selectPair(peer, 'host', 'srflx');
  assert.equal(scope.peers.length, 1);
  peer.close();
  for (let index = 0; index < 17; index++) new scope.RTCPeerConnection();
  assert.equal(scope.peers.length, 16);
  assert.equal(scope.qaMetricsFailure, 'active_peer_sample_limit');
  for (const active of [...scope.peers]) active.close();
  assert.equal(scope.peers.length, 0);
});

test('relay request identities are bounded, evicted explicitly and removed on close', () => {
  const ids = new BoundedRelayIDs(8);
  for (let index = 0; index < 1000; index++) {
    assert.equal(ids.track(String(index)), index+1);
    assert.ok(ids.size <= 8);
  }
  assert.equal(ids.evictions, 992);
  assert.equal(ids.track('999'), 1000);
  for (let index = 992; index < 1000; index++) ids.delete(String(index));
  assert.equal(ids.size, 0);
  assert.equal(ids.track('after-close'), 1001);
});

test('frame gate measures freezes as well as delayed frames and keeps the workload snapshot', () => {
  const scope = fixture();
  const metrics = scope.qaDeskMetrics;
  const frames = metrics.startFrames(0, 0);
  assert.equal(frames.sample(100, 1).maxGapMs, 0);
  const completed = frames.sample(1000, 1);
  assert.equal(metrics.frameAccepted(completed, 1000), true);
  assert.equal(metrics.frameAccepted(completed, 0), false);
  assert.equal(metrics.frameAccepted(frames.sample(1101, 1), 1000), false);
  assert.equal(metrics.frameAccepted(frames.sample(1102, 2), 1000), false);
  assert.equal(completed.maxGapMs, 900);
  const reset = metrics.startFrames(10, 0).sample(50, 9);
  assert.equal(metrics.frameAccepted(reset, 1000), false);
  assert.equal(metrics.frameAccepted(metrics.startFrames(-1, 0).sample(0, -1), 1000), false);
});

test('first-frame startup is separate and decoded timestamps exclude sampling jitter', () => {
  let now = 0;
  class FakeDecoder {
    constructor(options) { this.output = options.output; }
  }
  const scope = fixture({VideoDecoder: FakeDecoder, performance: {now: () => now}, 'fixture-brand-desk-diagnostics': {decodedFrames: 0}});
  const tracker = scope.qaDeskMetrics.startFrames(0, 0);
  const decoder = new scope.VideoDecoder({output() { scope['fixture-brand-desk-diagnostics'].decodedFrames++; }});
  now = 1009;
  decoder.output({});
  const first = tracker.sample(1055, 1);
  assert.equal(first.firstFrameMs, 1009);
  assert.equal(scope.qaDeskMetrics.frameAccepted(first, 1000), true);
  now = 1999;
  decoder.output({});
  const second = tracker.sample(2059, 2);
  assert.equal(second.maxGapMs, 990);
  assert.equal(scope.qaDeskMetrics.frameAccepted(second, 1000), true);
  now = 3000;
  decoder.output({});
  assert.equal(scope.qaDeskMetrics.frameAccepted(tracker.sample(3010, 3), 1000), false);
  tracker.stop();
});

test('a missing or late first frame still fails its startup deadline', () => {
  const scope = fixture();
  const waiting = scope.qaDeskMetrics.startFrames(0, 0);
  assert.equal(scope.qaDeskMetrics.frameAccepted(waiting.sample(60000, 0), 1000), true);
  assert.equal(scope.qaDeskMetrics.frameAccepted(waiting.sample(60001, 0), 1000), false);
  const late = scope.qaDeskMetrics.startFrames(0, 0);
  assert.equal(scope.qaDeskMetrics.frameAccepted(late.sample(60001, 1), 1000), false);
});

test('fixed and rotating carrier assertions require actual selected candidate evidence', async () => {
  const scope = fixture();
  const peer = new scope.RTCPeerConnection();
  selectPair(peer, 'host', 'srflx');
  await scope.qaDeskMetrics.assertCarrier('stun');
  await assert.rejects(scope.qaDeskMetrics.assertCarrier('turn'));
  selectPair(peer, 'relay', 'host');
  await scope.qaDeskMetrics.assertCarrier('turn');
  await assert.rejects(scope.qaDeskMetrics.assertCarrier('stun'));
  peer.stats = new Map();
  await assert.rejects(scope.qaDeskMetrics.assertCarrier('websocket'), /evidence missing/);
  selectPair(peer, 'unknown', 'host');
  await assert.rejects(scope.qaDeskMetrics.assertCarrier('turn'), /evidence missing/);
  peer.close();
  await scope.qaDeskMetrics.assertCarrier('websocket');
  await assert.rejects(scope.qaDeskMetrics.assertCarrier('constructor'));
});
