import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountFormResponse } from './account-qa-helpers.mjs';
import { EventEmitter } from 'node:events';
import { observeAccountResponses } from './account-authority-helpers.mjs';

test('authority diagnostics retain only the last 64 paths/statuses without queries', () => {
  const page = new EventEmitter();
  const responses = [];
  observeAccountResponses(page, responses);
  for (let i = 0; i < 1000; i++) page.emit('response', {
    url: () => `https://qa.example.test/path/${i}?sensitive=fixture`, status: () => 200,
  });
  assert.equal(responses.length, 64);
  assert.deepEqual(responses[0], { path: '/path/936', status: 200 });
  assert.deepEqual(responses.at(-1), { path: '/path/999', status: 200 });
});

test('form checks ignore unrelated POSTs, methods, origins and query strings', () => {
  const action = { url: 'https://qa.example.test/fixture-brand/account/register/', method: 'POST' };
  const reply = (url, method = 'POST') => ({ url: () => url, request: () => ({ method: () => method }) });
  assert.equal(accountFormResponse(reply(action.url), action), true);
  for (const value of [
    reply('https://qa.example.test/unrelated'),
    reply('https://other.example.test/fixture-brand/account/register/'),
    reply(action.url + '?unexpected=1'),
    reply(action.url, 'GET'),
  ]) assert.equal(accountFormResponse(value, action), false);
});
