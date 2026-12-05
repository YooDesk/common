import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { installLoadHistogram, pageErrorCounter, phaseReporter } from './load-harness.mjs';

test('latency distribution uses fixed storage and explicit conservative buckets', () => {
  const productID = 'fixture-brand';
  installLoadHistogram(productID);
  const histogram = globalThis[`${productID}-load-histogram`]();
  assert.equal(histogram.percentile(0.5), undefined);
  for (let i = 0; i < 100000; i++) histogram.record(i % 1000);
  const summary = histogram.summary();
  assert.equal(summary.samples, 100000);
  assert.equal(summary.bins, 256);
  assert.equal(summary.overflowSamples, 0);
  assert.ok(histogram.percentile(0.5) >= 499 && histogram.percentile(0.5) < 499 * 1.06);
  assert.ok(histogram.percentile(0.95) >= 949 && histogram.percentile(0.95) < 949 * 1.06);
  histogram.record(1e12);
  assert.equal(histogram.summary().overflowSamples, 1);
  assert.equal(histogram.percentile(1), 1e12);
  for (const value of [NaN, Infinity, -1]) assert.throws(() => histogram.record(value));
  delete globalThis[`${productID}-load-histogram`];
});

test('page-error reporting counts failures without retaining raw page text', () => {
  const page = new EventEmitter();
  const count = pageErrorCounter(page);
  const error = { get message() { throw new Error('raw fixture secret must not be read'); } };
  for (let i = 0; i < 10000; i++) page.emit('pageerror', error);
  assert.equal(count(), 10000);
});

test('phase logs reject raw page text and keep only a bounded allowed trace', () => {
  const lines = [];
  const reporter = phaseReporter((line) => lines.push(line));
  assert.throws(() => reporter.report('raw-fixture-secret'));
  for (let i = 0; i < 10000; i++) reporter.report('lease-acks-' + i);
  assert.equal(lines.length, 64);
  assert.deepEqual(reporter.snapshot(), { phase: 'lease-acks-9999', phaseEvents: 10000, loggedPhaseEvents: 64 });
});
