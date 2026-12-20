// 在隔离服务所在VM运行：真实剪贴板/文件/隐私及主机音源，不注入桌面或音频包。
import { productID } from './product-id.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { chromium } from 'playwright';

const fixture = resolve(process.argv[2]);
const config = JSON.parse(await readFile(resolve(fixture, 'config.json'), 'utf8'));
const certificate = new X509Certificate(await readFile(resolve(fixture, config.certificate)));
const pin = createHash('sha256')
  .update(certificate.publicKey.export({ type: 'spki', format: 'der' }))
  .digest('base64');
const id = randomUUID();
const local = resolve(fixture, `native-${id}`);
await mkdir(local);
const remote = local
  .replaceAll('\\', '/')
  .replace(/^([A-Za-z]):\//, '')
  .replace(/^\//, '');
const root = process.platform === 'win32' ? `drive-${local[0].toUpperCase()}` : 'system';
const report = { platform: process.platform };
const browser = await chromium.launch({
  headless: true,
  args: [`--ignore-certificate-errors-spki-list=${pin}`],
});
let page, player, task;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function request(suffix, body, expected = 200) {
  return page.evaluate(
    async ({ suffix, body, expected }) => {
      const d = window[document.documentElement.dataset.productId + '-desk-diagnostics'];
      const product = document.documentElement.dataset.productId;
      const upload = body?.action === 'files.write';
      const download = body?.action === 'files.read';
      const response = await fetch(
        `/${product}/webclient/desk/api/v2/sessions/${d.sessionId}/${suffix}/`,
        {
          method: body ? 'POST' : 'GET',
          headers: {
            'Content-Type': upload ? 'application/octet-stream' : 'application/json',
            ...(upload ? { 'X-Desk-Transfer-ID': String(body.transfer_id) } : {}),
            ...(download ? { Accept: 'application/octet-stream' } : {}),
            'X-CSRF-Token': d.csrf,
            'X-Request-ID': crypto.randomUUID(),
          },
          ...(body ? { body: upload ? Uint8Array.fromBase64(body.data) : JSON.stringify(body) } : {}),
        },
      );
      if (download && response.ok) return new Uint8Array(await response.arrayBuffer()).toBase64();
      const value = await response.json();
      if (response.status !== expected)
        throw new Error(
          `native ${suffix} ${body?.action || ''}: HTTP ${response.status} ${value.error?.message || ''}`,
        );
      return value.data;
    },
    { suffix, body, expected },
  );
}
const endpoint = (body, expected) => request('endpoint', body, expected);
try {
  page = await browser.newPage();
  await page.goto(`${config.public_origin}/${config.product_id}/webclient/desk/`);
  await page.fill(
    '#credential',
    (await readFile(resolve(fixture, config.access_key_file), 'utf8')).trim(),
  );
  await page.click('#login-form button');
  await page.waitForFunction(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.decodedFrames >= 3, null, {
    timeout: 45000,
  });
  const text = `isolated-native-${id}`;
  await request('clipboard', { kind: 'text', text });
  assert.equal((await request('clipboard')).text, text);
  const pixels = Buffer.from([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]);
  await request('clipboard', {
    kind: 'image',
    width: 2,
    height: 2,
    data: pixels.toString('base64'),
  });
  const image = await request('clipboard');
  assert.deepEqual([image.kind, image.width, image.height], ['image', 2, 2]);
  assert.equal(hash(Buffer.from(image.data, 'base64')), hash(pixels));
  await request('clipboard', { kind: 'image', width: 2, height: 2, data: 'AA==' }, 400);
  report.clipboard = { text: true, rgba: true, invalidRejected: true };
  const payload = Buffer.alloc(300001);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 17) % 256;
  const path = `${remote}/roundtrip.bin`;
  const transfer = await endpoint({
    action: 'files.upload',
    root_id: root,
    path,
    size: payload.length,
  });
  const receipt = await endpoint({
    action: 'files.write', transfer_id: transfer.transfer_id, data: payload.toString('base64'),
  });
  assert.equal(receipt.offset, payload.length);
  await endpoint({ action: 'files.commit', transfer_id: transfer.transfer_id });
  assert.equal(hash(await readFile(resolve(local, 'roundtrip.bin'))), hash(payload));
  if (process.platform === 'linux') {
    const owner = await stat(resolve(local, 'roundtrip.bin'));
    assert.equal(owner.uid, process.getuid(), '服务文件必须归真实图形用户，不能由root写出');
    const listing = await endpoint({ action: 'files.list', path: '' });
    assert.equal(listing.root, resolve(homedir(), 'Downloads', config.product_id));
    report.fileIdentity = { uid: owner.uid, gid: owner.gid, userDownloads: true };
  }
  const download = await endpoint({ action: 'files.download', root_id: root, path });
  const received = await endpoint({
    action: 'files.read', transfer_id: download.transfer_id, offset: 0,
  });
  assert.equal(hash(Buffer.from(received, 'base64')), hash(payload));
  const cancelled = await endpoint({
    action: 'files.upload',
    root_id: root,
    path: `${remote}/cancelled.bin`,
    size: payload.length,
  });
  await endpoint({
    action: 'files.write',
    transfer_id: cancelled.transfer_id,
    data: payload.subarray(0, 131072).toString('base64'),
  });
  await endpoint({ action: 'files.commit', transfer_id: cancelled.transfer_id }, 409);
  await endpoint({ action: 'files.cancel', transfer_id: cancelled.transfer_id });
  assert.deepEqual((await readdir(local)).sort(), ['roundtrip.bin']);
  await endpoint({
    action: 'files.create',
    root_id: root,
    path: `${remote}/empty.txt`,
    kind: 'file',
  });
  await endpoint({
    action: 'files.rename',
    root_id: root,
    path: `${remote}/empty.txt`,
    name: 'renamed.txt',
  });
  await endpoint({
    action: 'files.delete',
    root_id: root,
    path: `${remote}/renamed.txt`,
    kind: 'file',
  });
  await endpoint({ action: 'files.list', root_id: root, path: '../' }, 400);
  report.files = {
    uploadDownloadSha256: hash(payload),
    bytes: payload.length,
    cancelledClean: true,
    manage: true,
    traversalRejected: true,
  };
  if (process.platform === 'win32') {
    try {
      await endpoint({ action: 'privacy.set', enabled: true });
      assert.equal((await endpoint({ action: 'privacy.get' })).enabled, true);
      report.privacy = true;
    } finally {
      await endpoint({ action: 'privacy.set', enabled: false });
    }
    assert.equal((await endpoint({ action: 'privacy.get' })).enabled, false);
  } else {
    await endpoint({ action: 'privacy.set', enabled: true }, 501);
    report.privacyUnsupported = true;
  }
  // 20秒真实主机音源；浏览器必须收到原生捕获的非零Opus解码样本。
  const frames = 48000 * 20,
    samples = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    const sample = Math.round(Math.sin((i * 2 * Math.PI * 660) / 48000) * 10000);
    samples.writeInt16LE(sample, i * 4);
    samples.writeInt16LE(sample, i * 4 + 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(36 + samples.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(48000, 24);
  header.writeUInt32LE(192000, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(samples.length, 40);
  const wave = resolve(local, 'source.wav');
  await writeFile(wave, Buffer.concat([header, samples]));
  if (process.platform === 'win32') {
    task = `${productID}-native-audio-${id}`;
    const script = resolve(local, 'audio.ps1');
    await writeFile(
      script,
      `$player=New-Object System.Media.SoundPlayer '${wave.replaceAll("'", "''")}'; $player.PlaySync()`,
    );
    const setup = resolve(local, 'start-audio.ps1');
    await writeFile(
      setup,
      `$a=New-ScheduledTaskAction -Execute "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Argument '-NoProfile -ExecutionPolicy Bypass -File "${script}"'; $p=New-ScheduledTaskPrincipal -UserId coder -LogonType Interactive -RunLevel Limited; Register-ScheduledTask -TaskName '${task}' -Action $a -Principal $p -Force | Out-Null; Start-ScheduledTask -TaskName '${task}'`,
    );
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', setup]);
  } else {
    player = spawn('pw-play', ['--volume=0.5', wave], {
      env: { ...process.env, XDG_RUNTIME_DIR: '/run/user/1000' },
    });
    let error = '';
    player.stderr.on('data', (bytes) => {
      error += bytes;
    });
    player.on('error', (e) => {
      error += e.message;
    });
    report.playerError = () => error;
  }
  await page.locator('#audio').click({ force: true });
  await page.waitForFunction(
    () => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.audioDecoded >= 20 && window[document.documentElement.dataset.productId + '-desk-diagnostics']?.audioEnergy > 0.001,
    null,
    { timeout: 20000 },
  );
  report.audio = await page.evaluate(() => ({
    frames: window[document.documentElement.dataset.productId + '-desk-diagnostics'].audioDecoded,
    energy: window[document.documentElement.dataset.productId + '-desk-diagnostics'].audioEnergy,
    format: window[document.documentElement.dataset.productId + '-desk-diagnostics'].audioFormat,
  }));
  if (typeof report.playerError === 'function') report.playerError = report.playerError();
  report.ok = true;
} catch (error) {
  report.error = error.message;
  report.diagnostic = await page
    ?.evaluate(() => ({
      state: document.querySelector('#status')?.dataset.state,
      status: document.querySelector('#status')?.textContent,
      message: document.querySelector('#message')?.textContent,
      diagnostic: window[document.documentElement.dataset.productId + '-desk-diagnostics'] && {
        frames: window[document.documentElement.dataset.productId + '-desk-diagnostics'].decodedFrames,
        received: window[document.documentElement.dataset.productId + '-desk-diagnostics'].receivedFrames,
        session: window[document.documentElement.dataset.productId + '-desk-diagnostics'].sessionId,
      },
    }))
    .catch(() => null);
  if (typeof report.playerError === 'function') report.playerError = report.playerError();
  throw error;
} finally {
  player?.kill();
  if (task)
    execFileSync('powershell.exe', [
      '-NoProfile',
      '-Command',
      `Stop-ScheduledTask -TaskName '${task}' -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName '${task}' -Confirm:$false -ErrorAction SilentlyContinue`,
    ]);
  if (page) {
    await page
      .evaluate(async () => {
        const d = window[document.documentElement.dataset.productId + '-desk-diagnostics'];
        if (!d?.sessionId) return;
        const base = `/${document.documentElement.dataset.productId}/webclient/desk/api/v2/sessions/${d.sessionId}/`;
        const headers = { 'X-CSRF-Token': d.csrf, 'X-Request-ID': crypto.randomUUID() };
        await fetch(`${base}endpoint/`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'privacy.set', enabled: false }),
        });
        await fetch(base, {
          method: 'DELETE',
          headers: { ...headers, 'X-Request-ID': crypto.randomUUID() },
        });
      })
      .catch(() => {});
  }
  await browser.close();
  await writeFile(
    resolve(fixture, 'native-capabilities-report.json'),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
  await rm(local, { recursive: true, force: true });
}
