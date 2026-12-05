// 仅由SSH测试主机上的Node调用；普通浏览器连接同一主机的真实desk服务。
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function until(predicate, label) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`File browser condition timed out: ${label}`);
}
export async function verifyDeskFiles({ browser, url, key, testRoot, outputDirectory }) {
  const windows = process.platform === 'win32';
  const testDirectory = path.resolve(testRoot, `files-experience-${Date.now()}`);
  assert(testDirectory.startsWith(path.resolve(testRoot) + path.sep));
  await mkdir(testDirectory);
  const page = await browser.newPage({
    acceptDownloads: true,
    viewport: { width: 1360, height: 900 },
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const requests = [];
  const responses = [];
  page.on('response', (response) => {
    if (response.url().endsWith('/endpoint/')) {
      const body = response.request().postDataJSON();
      responses.push({
        action: body.action,
        status: response.status(),
        transfer_id: body.transfer_id,
      });
    }
  });
  await page.addInitScript(() => {
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const gate = window.__fileProbeGate;
      const requestUrl = new URL(typeof input === 'string' ? input : input.url, location.href);
      const matches =
        gate &&
        !gate.held &&
        requestUrl.origin === location.origin &&
        requestUrl.pathname.endsWith('/endpoint/') &&
        init?.body &&
        JSON.parse(init.body).action === gate.action;
      if (matches && gate.before) {
        gate.held = true;
        await new Promise((resolve) => {
          gate.release = resolve;
        });
      }
      const response = await originalFetch(input, init);
      if (matches && !gate.before) {
        gate.held = true;
        gate.created = (await response.clone().json()).data;
        await new Promise((resolve) => {
          gate.release = resolve;
        });
      }
      return response;
    };
  });
  await page.route('**/endpoint/', async (route) => {
    const body = route.request().postDataJSON();
    requests.push(body);
    await route.continue();
  });
  const holdResponse = (action, before = false) =>
    page.evaluate(
      (gate) => {
        window.__fileProbeGate = gate;
      },
      { action, before },
    );
  const held = () => page.evaluate(() => !!window.__fileProbeGate?.release);
  const releaseResponse = () =>
    page.evaluate(() => {
      window.__fileProbeGate?.release?.();
      window.__fileProbeGate = undefined;
    });
  const report = { url, browserHost: process.platform };
  const row = (name) =>
    page
      .locator('#file-tasks li')
      .filter({ has: page.locator('.file-task-name').filter({ hasText: name }) });
  const stateOf = async (name) => await row(name).last().getAttribute('data-state');
  const complete = (name) => until(async () => (await stateOf(name)) === 'completed', name);
  async function openTestDirectory() {
    await page
      .getByRole('button', { name: windows ? '转到 我的电脑' : '转到 /', exact: true })
      .click();
    if (windows) {
      await page
        .getByRole('button', { name: `打开磁盘 ${path.parse(testDirectory).root}`, exact: true })
        .click();
    }
    const relative = testDirectory.slice(path.parse(testDirectory).root.length);
    for (const part of relative.split(path.sep)) {
      await page.getByRole('button', { name: `打开目录 ${part}`, exact: true }).click();
    }
    await until(
      async () =>
        path.normalize(await page.locator('#file-path').getAttribute('data-path')) ===
        testDirectory,
      'full current directory',
    );
  }
  async function login() {
    const accessSession = page.waitForResponse((response) =>
      response.url().endsWith('/access/v2/session/'),
    );
    await page.goto(url);
    await accessSession;
    if (await page.locator('#credential').isVisible()) {
      await page.fill('#credential', key);
      await page.click('#login-form button');
    }
    await page.waitForFunction(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.decodedFrames > 0);
    await page.locator('#toolbar').hover();
    await page.click('#toolbar-pin');
    await page.click('#files');
    await until(
      async () => !!(await page.locator('#file-path').getAttribute('data-path')),
      'initial location',
    );
  }
  try {
    await login();
    report.initialPath = await page.locator('#file-path').getAttribute('data-path');
    assert.equal(await page.locator('#file-root-shortcut').count(), 0);
    assert(await page.getByRole('button', { name: '默认存储位置', exact: true }).isVisible());
    await page
      .getByRole('button', { name: windows ? '转到 我的电脑' : '转到 /', exact: true })
      .click();
    if (windows) {
      await until(
        async () => (await page.locator('#file-path').getAttribute('data-path')) === '我的电脑',
        'My Computer',
      );
      report.drives = await page.locator('#file-list .file-name').allTextContents();
      assert(report.drives.includes('C:\\'));
      assert(await page.locator('#file-upload').isDisabled());
      await page
        .locator('#file-panel')
        .screenshot({ path: path.join(outputDirectory, 'files-computer.png') });
    } else {
      await until(
        async () => (await page.locator('#file-path').getAttribute('data-path')) === '/',
        'Linux root',
      );
      report.systemRoot = '/';
    }
    await openTestDirectory();
    report.currentPath = await page.locator('#file-path').getAttribute('data-path');
    report.clickedAncestors = [];
    let ancestor = testDirectory;
    while (true) {
      await page.getByRole('button', { name: `转到 ${ancestor}`, exact: true }).click();
      await until(
        async () =>
          path.normalize(await page.locator('#file-path').getAttribute('data-path')) === ancestor,
        'ancestor breadcrumb',
      );
      report.clickedAncestors.push(ancestor);
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    await page.click('#file-default');
    await until(
      async () =>
        (await page.locator('#file-path').getAttribute('data-path')) === report.initialPath,
      'default storage shortcut',
    );
    report.defaultStorageShortcut = true;
    await openTestDirectory();
    const payload = Buffer.alloc(1024 * 1024 + 13);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 73 + 11) & 255;
    const batch = [
      { name: '中文 空格.bin', mimeType: 'application/octet-stream', buffer: payload },
      { name: 'empty.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(0) },
      {
        name: 'speed.bin',
        mimeType: 'application/octet-stream',
        buffer: Buffer.alloc(4 * 1024 * 1024, 17),
      },
    ];
    const started = Date.now();
    await page.setInputFiles('#file-upload', batch);
    for (const file of batch) await complete(file.name);
    report.batchMs = Date.now() - started;
    report.batchSha256 = {};
    for (const file of batch) {
      const actual = await readFile(path.join(testDirectory, file.name));
      assert.equal(hash(actual), hash(file.buffer));
      report.batchSha256[file.name] = hash(actual);
    }
    const downloadEvent = page.waitForEvent('download');
    await page.getByRole('button', { name: '下载 中文 空格.bin', exact: true }).click();
    const download = await downloadEvent;
    assert.equal(hash(await readFile(await download.path())), hash(payload));
    report.downloadIntegrity = true;
    await page.setInputFiles('#file-upload', [
      {
        name: '中文 空格.bin',
        mimeType: 'application/octet-stream',
        buffer: Buffer.from('conflict'),
      },
      {
        name: 'after-conflict.bin',
        mimeType: 'application/octet-stream',
        buffer: Buffer.from('next'),
      },
    ]);
    await complete('after-conflict.bin');
    await complete('中文 空格.bin');
    assert.equal(hash(await readFile(path.join(testDirectory, '中文 空格.bin'))), hash(payload));
    assert.equal(await readFile(path.join(testDirectory, '中文 空格 (2).bin'), 'utf8'), 'conflict');
    assert.match(await row('中文 空格.bin').last().innerText(), /保存为 中文 空格 \(2\).bin/);
    await page.setInputFiles('#file-upload', {
      name: '中文 空格.bin',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from('third'),
    });
    await complete('中文 空格.bin');
    assert.equal(await readFile(path.join(testDirectory, '中文 空格 (3).bin'), 'utf8'), 'third');
    report.duplicateUploadNames = ['中文 空格 (2).bin', '中文 空格 (3).bin'];
    await holdResponse('files.commit', true);
    await page.setInputFiles('#file-upload', {
      name: 'commit-race.bin',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from('uploaded'),
    });
    await until(held, 'held commit before request');
    await writeFile(path.join(testDirectory, 'commit-race.bin'), 'external');
    await releaseResponse();
    await complete('commit-race.bin');
    assert.equal(await readFile(path.join(testDirectory, 'commit-race.bin'), 'utf8'), 'external');
    assert.equal(
      await readFile(path.join(testDirectory, 'commit-race (2).bin'), 'utf8'),
      'uploaded',
    );
    assert.match(await row('commit-race.bin').last().innerText(), /保存为 commit-race \(2\).bin/);
    report.commitCollisionPreservesBothFiles = true;
    await writeFile(path.join(testDirectory, 'manual-refresh.txt'), 'refresh');
    await page.click('#file-refresh');
    await page.getByRole('button', { name: '下载 manual-refresh.txt', exact: true }).waitFor();
    report.manualRefresh = true;
    await page.locator('#file-browser').evaluate((element) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(['dragged'], 'drag.bin'));
      element.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer }));
    });
    await complete('drag.bin');
    assert.equal(await readFile(path.join(testDirectory, 'drag.bin'), 'utf8'), 'dragged');
    report.dragUpload = true;
    await holdResponse('files.stream');
    const cancelledBytes = Buffer.alloc(2 * 1024 * 1024, 93);
    await page.setInputFiles('#file-upload', [
      { name: 'cancel.bin', mimeType: 'application/octet-stream', buffer: cancelledBytes },
      {
        name: 'after-cancel.bin',
        mimeType: 'application/octet-stream',
        buffer: Buffer.from('queued'),
      },
    ]);
    await until(held, 'held real write');
    await page.getByRole('button', { name: '取消 cancel.bin', exact: true }).click();
    await releaseResponse();
    await complete('after-cancel.bin');
    assert.equal((await readdir(testDirectory)).includes('cancel.bin'), false);
    await page.getByRole('button', { name: '重试 cancel.bin', exact: true }).click();
    await complete('cancel.bin');
    assert.equal(
      hash(await readFile(path.join(testDirectory, 'cancel.bin'))),
      hash(cancelledBytes),
    );
    report.cancelLateWriteAndExplicitRetry = true;
    report.lateBeginRounds = 0;
    for (let round = 0; round < 3; round++) {
      await holdResponse('files.upload');
      const name = `late-begin-${round}.bin`;
      await page.setInputFiles('#file-upload', {
        name,
        mimeType: 'application/octet-stream',
        buffer: Buffer.from('cancel'),
      });
      await until(held, 'held real begin');
      const created = await page.evaluate(() => window.__fileProbeGate.created);
      await page.selectOption('#mode', 'view');
      await page.waitForFunction(() => !window[document.documentElement.dataset.productId + '-desk-diagnostics'].modePending);
      await page.selectOption('#mode', 'control');
      await page.waitForFunction(() => !window[document.documentElement.dataset.productId + '-desk-diagnostics'].modePending);
      await releaseResponse();
      await until(
        () =>
          requests.some(
            (request) =>
              request.action === 'files.cancel' && request.transfer_id === created.transfer_id,
          ),
        'reclaim late begin',
      );
      assert(
        !requests.some(
          (request) =>
            request.action === 'files.stream' && request.transfer_id === created.transfer_id,
        ),
      );
      await until(
        async () =>
          !(await readdir(testDirectory)).some((name) => name.startsWith('.desk-transfer-')),
        'temporary cleanup',
      );
      report.lateBeginRounds++;
    }
    await page.selectOption('#mode', 'view');
    await page.waitForFunction(() => !window[document.documentElement.dataset.productId + '-desk-diagnostics'].modePending);
    const before = requests.filter((request) => request.action.startsWith('files.')).length;
    await page.setInputFiles('#file-upload', {
      name: 'readonly.bin',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from('blocked'),
    });
    await page.evaluate(() => {
      document.getElementById('file-refresh').dispatchEvent(new Event('click'));
      document.getElementById('file-default').dispatchEvent(new Event('click'));
      document.querySelector('#file-path button').dispatchEvent(new Event('click'));
    });
    assert.equal(requests.filter((request) => request.action.startsWith('files.')).length, before);
    report.viewModeSendsNoFileOperations = true;
    await page.selectOption('#mode', 'control');
    await page.waitForFunction(() => !window[document.documentElement.dataset.productId + '-desk-diagnostics'].modePending);
    await page.click('#files');
    await until(
      async () =>
        path.normalize(await page.locator('#file-path').getAttribute('data-path')) ===
        testDirectory,
      'same directory after mode switch',
    );
    // 公开API也必须拒绝无效根ID、绝对路径和越界路径。
    report.invalidPaths = await page.evaluate(async () => {
      const prefix = location.pathname.replace(/\/webclient\/desk\/.*$/, '/webclient/desk/api/v2');
      const result = [];
      for (const body of [
        { action: 'files.list', root_id: '../root', path: '' },
        { action: 'files.list', root_id: 'default', path: '../' },
        { action: 'files.list', root_id: 'default', path: '/etc' },
        { action: 'files.list', root_id: 'default', path: 'C:\\Windows' },
      ]) {
        const response = await fetch(
          `${prefix}/sessions/${window[document.documentElement.dataset.productId + '-desk-diagnostics'].sessionId}/endpoint/`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-CSRF-Token': window[document.documentElement.dataset.productId + '-desk-diagnostics'].csrf,
              'X-Request-ID': crypto.randomUUID(),
            },
            body: JSON.stringify(body),
          },
        );
        result.push(response.status);
      }
      return result;
    });
    assert(report.invalidPaths.every((status) => status === 400));
    await page
      .locator('#file-panel')
      .screenshot({ path: path.join(outputDirectory, 'files-experience.png') });
    await page.setViewportSize({ width: 390, height: 700 });
    const bounds = await page.locator('#file-panel').boundingBox();
    assert(bounds.x >= 0 && bounds.x + bounds.width <= 391);
    assert((await page.locator('#file-list').boundingBox()).height >= 80);
    await page
      .locator('#file-panel')
      .screenshot({ path: path.join(outputDirectory, 'files-experience-narrow.png') });
    report.narrowLayout = true;
    await page.setViewportSize({ width: 1360, height: 900 });
    await holdResponse('files.stream');
    await page.setInputFiles('#file-upload', {
      name: 'disconnect.bin',
      mimeType: 'application/octet-stream',
      buffer: Buffer.alloc(1024 * 1024, 29),
    });
    await until(held, 'held disconnect write');
    const logoutResponse = page.waitForResponse((response) =>
      response.url().endsWith('/access/v2/logout/'),
    );
    await page.click('#logout');
    await logoutResponse;
    await page.locator('#credential').waitFor({ state: 'visible' });
    await releaseResponse();
    await until(
      async () =>
        !(await readdir(testDirectory)).some((name) => name.startsWith('.desk-transfer-')),
      'disconnect cleanup',
    );
    assert.equal((await readdir(testDirectory)).includes('disconnect.bin'), false);
    await login();
    await openTestDirectory();
    await page.setInputFiles('#file-upload', {
      name: 'recovered.bin',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from('recovered'),
    });
    await complete('recovered.bin');
    report.disconnectCleanupAndRecovery = true;
    assert.deepEqual(errors, []);
    report.pageErrors = errors;
    return report;
  } catch (error) {
    const failure = await page.evaluate(() => ({
      session: window[document.documentElement.dataset.productId + '-desk-diagnostics']?.sessionId,
      readonly: window[document.documentElement.dataset.productId + '-desk-diagnostics']?.readOnly,
      path: document.getElementById('file-path').dataset.path,
      fileError: document.getElementById('file-error').textContent,
      status: document.getElementById('file-status').textContent,
      tasks: Array.from(document.querySelectorAll('#file-tasks li')).map((row) => ({
        name: row.dataset.name,
        state: row.dataset.state,
        text: row.innerText,
      })),
    }));
    await writeFile(
      path.join(outputDirectory, 'files-experience-failure.json'),
      JSON.stringify({ message: error.message, failure, responses: responses.slice(-20) }, null, 2),
    );
    console.error(
      JSON.stringify({ message: error.message, failure, responses: responses.slice(-20) }),
    );
    throw error;
  } finally {
    await releaseResponse().catch(() => {});
    await page
      .locator('#logout')
      .click({ timeout: 5000 })
      .catch(() => {});
    await page.close();
    const cleanupPath = path.resolve(testDirectory);
    assert(
      cleanupPath.startsWith(path.resolve(testRoot) + path.sep) &&
        path.basename(cleanupPath).startsWith('files-experience-'),
    );
    await rm(cleanupPath, { recursive: true, force: true });
  }
}
