// 此模块只在SSH目标主机运行，验证真实HTTP动作、磁盘结果与取消清理。
import assert from 'node:assert/strict';
import { readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';

export async function verifyFileManagement({ browser, url, key, outputDirectory }) {
  const page = await browser.newPage({
    acceptDownloads: true,
    viewport: { width: 1360, height: 900 },
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  let testPath;
  const report = {};
  const row = (name) =>
    page.locator('#file-list li').filter({
      has: page
        .locator('.file-name')
        .filter({ hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }),
    });
  const task = (name) => page.locator('#file-tasks li').filter({ hasText: name }).last();
  async function settle() {
    await page.waitForFunction(
      () => document.getElementById('file-list').getAttribute('aria-busy') === 'false',
    );
  }
  async function create(name, directory = false) {
    await settle();
    await page.click(directory ? '#file-mkdir' : '#file-new');
    await page.fill('#file-name', name);
    await page.click('#file-dialog-submit');
    await page.locator('#file-dialog').waitFor({ state: 'hidden' });
    await row(name).waitFor();
  }
  async function rename(from, to) {
    await settle();
    await row(from)
      .getByRole('button', { name: `重命名 ${from}`, exact: true })
      .click();
    await page.fill('#file-name', to);
    await page.click('#file-dialog-submit');
    await page.locator('#file-dialog').waitFor({ state: 'hidden' });
    await row(to).waitFor();
  }
  async function remove(name) {
    await settle();
    await row(name)
      .getByRole('button', { name: `删除 ${name}`, exact: true })
      .click();
    await page.click('#file-dialog-submit');
    await page.locator('#file-dialog').waitFor({ state: 'hidden' });
    await row(name).waitFor({ state: 'hidden' });
  }
  try {
    await page.goto(url);
    await page.fill('#credential', key);
    await page.click('#login-form button');
    await page.waitForFunction(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.decodedFrames > 0);
    await page.locator('#toolbar').hover();
    await page.click('#toolbar-pin');
    await page.click('#files');
    await settle();
    const parent = await page.locator('#file-path').getAttribute('data-path');
    const name = `management-${Date.now()}`;
    await create(name, true);
    testPath = path.resolve(parent, name);
    assert(testPath.startsWith(path.resolve(parent) + path.sep));
    await row(name)
      .getByRole('button', { name: `打开目录 ${name}`, exact: true })
      .click();
    await settle();
    await create('空白.txt');
    assert.equal((await readFile(path.join(testPath, '空白.txt'))).length, 0);
    await create('文件夹', true);
    await rename('空白.txt', '改名.txt');
    await rename('文件夹', '改名文件夹');
    assert((await readdir(testPath)).includes('改名.txt'));
    // 重命名输入默认只选中文件主体。
    await row('改名.txt').getByRole('button', { name: '重命名 改名.txt', exact: true }).click();
    assert.deepEqual(
      await page.locator('#file-name').evaluate((e) => [e.selectionStart, e.selectionEnd]),
      [0, 2],
    );
    await page.click('#file-dialog-cancel');
    await create('存在.txt');
    await row('改名.txt').getByRole('button', { name: '重命名 改名.txt', exact: true }).click();
    await page.fill('#file-name', '存在.txt');
    await page.click('#file-dialog-submit');
    await page.waitForFunction(() =>
      document.getElementById('file-dialog-error').textContent.includes('名称已存在'),
    );
    assert((await readdir(testPath)).includes('改名.txt'));
    await page.click('#file-dialog-cancel');
    await row('改名.txt').getByRole('button', { name: '删除 改名.txt', exact: true }).click();
    await page.click('#file-dialog-cancel');
    assert((await readdir(testPath)).includes('改名.txt'));
    await row('改名文件夹')
      .getByRole('button', { name: '打开目录 改名文件夹', exact: true })
      .click();
    await settle();
    await create('子文件.txt');
    await page.getByRole('button', { name: `转到 ${testPath}`, exact: true }).click();
    await settle();
    await remove('改名文件夹');
    await remove('改名.txt');
    report.createRenameDeleteFilesAndNonemptyFolders = true;
    report.conflictAndCancelPreserveFiles = true;
    // 在第二个真实数据块之前暂停，观察50%与两种方向取消。
    for (const direction of ['upload', 'download']) {
      let heldResolve, release, handledResolve;
      const handled = new Promise((resolve) => (handledResolve = resolve));
      const held = new Promise((resolve) => (heldResolve = resolve));
      const gate = new Promise((resolve) => (release = resolve));
      let count = 0;
      const action = direction === 'upload' ? 'files.stream' : 'files.read';
      const handler = async (route) => {
        const body = route.request().postDataJSON();
        const blocked = body.action === action && ++count === 2;
        if (blocked) {
          heldResolve();
          await gate;
        }
        await route.continue();
        if (blocked) handledResolve();
      };
      await page.route('**/endpoint/', handler);
      const filename = direction === 'upload' ? 'cancel-upload.bin' : 'cancel-download.bin';
      if (direction === 'upload')
        await page.setInputFiles('#file-upload', {
          name: filename,
          mimeType: 'application/octet-stream',
          buffer: Buffer.alloc(131072, 17),
        });
      else {
        await page.setInputFiles('#file-upload', {
          name: filename,
          mimeType: 'application/octet-stream',
          buffer: Buffer.alloc(262144, 19),
        });
        await task(filename).locator('[aria-label]').count();
        await page.waitForFunction(
          (n) =>
            Array.from(document.querySelectorAll('#file-tasks li')).some(
              (e) => e.dataset.name === n && e.dataset.state === 'completed',
            ),
          filename,
        );
        await row(filename)
          .getByRole('button', { name: `下载 ${filename}`, exact: true })
          .click();
      }
      await Promise.race([
        held,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('transfer gate timeout')), 15000),
        ),
      ]);
      await page.waitForTimeout(150);
      // 百分比按已确认字节渲染。
      assert.match(await task(filename).innerText(), /50%/);
      await page.getByRole('button', { name: `取消 ${filename}`, exact: true }).click();
      release();
      await handled;
      await page.unroute('**/endpoint/', handler);
      await page.waitForFunction(
        (n) =>
          Array.from(document.querySelectorAll('#file-tasks li'))
            .filter((e) => e.dataset.name === n)
            .at(-1)?.dataset.state === 'cancelled',
        filename,
      );
      await page.waitForTimeout(200);
      if (direction === 'upload') assert(!(await readdir(testPath)).includes(filename));
      assert(!(await readdir(testPath)).some((n) => n.startsWith('.desk-transfer-')));
      report[`${direction}PercentageAndCancellation`] = true;
    }
    await page.click('#file-new');
    await page.fill('#file-name', 'stale.txt');
    await page.keyboard.press('Escape');
    await page.selectOption('#mode', 'view');
    await page.waitForFunction(() => !window[document.documentElement.dataset.productId + '-desk-diagnostics'].modePending);
    assert(!(await readdir(testPath)).includes('stale.txt'));
    await page.selectOption('#mode', 'control');
    await page.waitForFunction(() => !window[document.documentElement.dataset.productId + '-desk-diagnostics'].modePending);
    await page.click('#files');
    await settle();
    await create('恢复.txt');
    report.modeRecovery = true;
    report.apiBoundaries = await page.evaluate(async () => {
      const base = location.pathname.replace(/\/webclient\/desk\/.*$/, '/webclient/desk/api/v2');
      const csrf = window[document.documentElement.dataset.productId + '-desk-diagnostics'].csrf;
      async function post(route, body) {
        return fetch(`${base}/${route}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': csrf,
            'X-Request-ID': crypto.randomUUID(),
          },
          body: JSON.stringify(body),
        });
      }
      const endpoint = `sessions/${window[document.documentElement.dataset.productId + '-desk-diagnostics'].sessionId}/endpoint/`;
      const invalid = [];
      for (const body of [
        { action: 'files.delete', path: '', kind: 'directory' },
        { action: 'files.create', path: '../escape', kind: 'file' },
        { action: 'files.rename', path: 'a', name: '../escape' },
        { action: 'files.delete', path: 'a', kind: 'file', recursive: true },
      ])
        invalid.push((await post(endpoint, body)).status);
      const created = await post('sessions/', {
        protocol_version: 2,
        target_id: 'local',
        options: { read_only: true },
        client_features: ['h264s'],
      });
      const id = (await created.json()).data.business_session_id;
      const route = `sessions/${id}/endpoint/`;
      try {
        for (let n = 0; n < 50; n++) {
          if ((await post(route, { action: 'files.list', path: '' })).status === 200) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        const readonly = [];
        for (const body of [
          { action: 'files.create', path: 'readonly-create', kind: 'file' },
          { action: 'files.delete', path: 'readonly-delete', kind: 'directory' },
          { action: 'files.rename', path: 'readonly-rename', name: 'forbidden' },
        ])
          readonly.push((await post(route, body)).status);
        return { invalid, readonly };
      } finally {
        await fetch(`${base}/sessions/${id}/`, {
          method: 'DELETE',
          headers: { 'X-CSRF-Token': csrf, 'X-Request-ID': crypto.randomUUID() },
        });
      }
    });
    assert.deepEqual(report.apiBoundaries, {
      invalid: [400, 400, 400, 400],
      readonly: [403, 403, 403],
    });
    await page.setViewportSize({ width: 390, height: 700 });
    assert(
      await page.evaluate(
        () =>
          document.getElementById('file-list').getBoundingClientRect().bottom <=
          document.querySelector('.file-transfers').getBoundingClientRect().top,
      ),
      'directory and transfers must not overlap',
    );
    await page
      .locator('#file-panel')
      .screenshot({ path: path.join(outputDirectory, 'management-narrow.png') });
    const box = await page.locator('#file-panel').boundingBox();
    assert(box.x >= 0 && box.x + box.width <= 391);
    assert.deepEqual(errors, []);
    report.pageErrors = errors;
    return report;
  } finally {
    await page
      .locator('#logout')
      .click({ timeout: 5000 })
      .catch(() => {});
    await page.close();
    if (testPath) {
      assert(path.basename(testPath).startsWith('management-'));
      await rm(testPath, { recursive: true, force: true });
    }
  }
}
