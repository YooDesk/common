import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { remoteDiagnostics } from './remote-diagnostics.mjs';

let browser;
try {
  const executablePath = process.env.REMOTE_ACCESS_QA_BROWSER || (process.platform === 'win32' ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : undefined);
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage();
  const diagnostics = remoteDiagnostics();
  page.on('console', (message) => diagnostics.console(message.type(), message.type() === 'info' ? message.text() : undefined));
  page.on('pageerror', () => diagnostics.pageError());
  const pageError = new Promise((resolve) => page.once('pageerror', resolve));
  await page.evaluate(() => {
    for (let i = 0; i < 100; i++) {
      console.error('fixture-secret-in-error');
      console.info('resume-step:probe-failed:fixture-secret-in-phase');
      console.info('resume-step:initial-bound');
    }
    setTimeout(() => { throw new Error('fixture-secret-in-page-error'); }, 0);
  });
  await pageError;
  const snapshot = diagnostics.snapshot();
  assert.equal(snapshot.socketErrors, 100);
  assert.equal(snapshot.pageErrors, 1);
  assert.equal(snapshot.resumeSteps.length, 64);
  assert.equal(JSON.stringify(snapshot).includes('fixture-secret'), false);
  console.log('Remote diagnostics: real browser errors counted, traces bounded, fixed fake secrets excluded');
} finally {
  await browser?.close();
}
