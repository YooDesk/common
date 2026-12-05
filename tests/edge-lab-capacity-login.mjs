import { productID } from './product-id.mjs';
// 独立设备逐一走正式PKCE和浏览器授权；不导入或共享Connector令牌。
import { readFileSync, appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';

const config = JSON.parse(readFileSync(0, 'utf8'));
const results = [];
let browser;
let phase = 'startup';
let index = null;
let auth;
const diagnostics = [];
try {
  browser = await chromium.launch({
    channel: 'chromium',
    headless: true,
    args: [`--ignore-certificate-errors-spki-list=${config.spki}`],
  });
  const context = await browser.newContext();
  auth = await context.newPage();
  auth.on('response', (response) => {
    if (diagnostics.length < 30)
      diagnostics.push({ path: new URL(response.url()).pathname, status: response.status() });
  });
  auth.setDefaultTimeout(20000);
  phase = 'account_login';
  await auth.goto(config.account_origin + `/${productID}/account/login/`);
  await auth.getByLabel('邮箱', { exact: true }).fill(config.email);
  await auth.getByLabel('密码', { exact: true }).fill(config.password);
  await auth.getByRole('button', { name: '邮箱登录', exact: true }).click();
  await auth.waitForURL(`**/${productID}/account/`);
  const headers = { [`x-${productID}-lab`]: '1' };
  let lastLoginStart = 0;
  const read = async (profileIndex = index) => {
    const response = await context.request.get(
      `${config.manager}/lab/v1/devices/${profileIndex}/state/`,
      {
        headers,
      },
    );
    if (!response.ok()) throw new Error('manager_state_failed');
    return response.json();
  };
  const pendingOnline = [];
  const recovering = [];
  const checkOnline = async (profileIndex, initial) => {
    let state = initial;
    let stable = state.server_connected && state.state === 'logged_in' ? 3 : 0;
    const until = Date.now() + 60000;
    while (stable < 3) {
      state = await read(profileIndex);
      stable = state.server_connected && state.state === 'logged_in' ? stable + 1 : 0;
      if (Date.now() > until) throw new Error('native_online_timeout');
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const item = { index: profileIndex, device_id: state.device_id, server_connected: true };
    results.push(item);
    if (config.progress_file)
      appendFileSync(
        config.progress_file,
        JSON.stringify({ role: config.role, ...item, at: Date.now() }) + '\n',
      );
  };
  const finishOnline = async (task) => {
    const failure = await task;
    if (failure) {
      phase = 'native_online';
      index = failure.index;
      throw failure.error;
    }
  };
  for (index = 0; index < (config.directory_only ? 0 : config.count); index++) {
    phase = 'profile_state';
    let state = await read();
    // 已有持久身份的恢复与新设备批准独立推进；末尾仍逐一确认Native在线并查Global权威目录。
    // 不将恢复中身份写成在线，也不因某个旧身份的退避等待阻塞其他新身份正式授权。
    if (state.state === 'restoring' || (state.has_account && !state.server_connected)) {
      recovering.push({ index, state });
      continue;
    }
    if (!state.has_account && state.state !== 'restoring' && !state.server_connected) {
      phase = 'pkce_start';
      if (state.state !== 'waiting_browser') {
        // 正式注册每源30次/分钟；串行批准仍需保证最小间隔，不放宽服务端限流。
        await new Promise((resolve) =>
          setTimeout(resolve, Math.max(0, 2200 - (Date.now() - lastLoginStart))),
        );
        lastLoginStart = Date.now();
        const commandId = randomUUID();
        const response = await context.request.post(
          `${config.manager}/lab/v1/devices/${index}/commands/`,
          {
            headers: { ...headers, Origin: config.manager },
            data: {
              action: 'login',
              request_id: commandId,
              instance_id: state.instance_id,
              account_epoch: state.account_epoch,
            },
          },
        );
        if (!response.ok()) throw new Error('manager_command_failed');
        state = await read();
        if (state.last_result?.request_id !== commandId || state.last_result.success !== true)
          throw new Error('manager_login_rejected');
      }
      phase = 'pkce_url';
      const until = Date.now() + 20000;
      while (!(state = await read()).authorization_url) {
        if (Date.now() > until) throw new Error('pkce_url_timeout');
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      phase = 'consent';
      await auth.goto(state.authorization_url);
      const email = auth.getByLabel('邮箱', { exact: true });
      if (await email.isVisible()) {
        await email.fill(config.email);
        await auth.getByLabel('密码', { exact: true }).fill(config.password);
        await auth.locator('form').filter({ has: email }).locator('button[type=submit]').click();
      } else {
        await auth.locator('form button[type=submit]').click();
      }
    }
    // 批准仍严格串行/限流；最多4项并行等待Native确认，避免浏览器空等阻塞下一项批准。
    const profileIndex = index;
    pendingOnline.push(
      checkOnline(profileIndex, state).then(
        () => null,
        (error) => ({ index: profileIndex, error }),
      ),
    );
    if (pendingOnline.length >= 4) await finishOnline(pendingOnline.shift());
  }
  for (const task of pendingOnline) await finishOnline(task);
  for (const item of recovering) {
    phase = 'native_online';
    index = item.index;
    await checkOnline(item.index, await read(item.index));
  }
  results.sort((a, b) => a.index - b.index);
  phase = 'authoritative_directory';
  const directory = [];
  let cursor = '';
  const seenCursors = new Set();
  do {
    const url = new URL(`/${productID}/api/v2/browser/devices/`, config.account_origin);
    url.search = new URLSearchParams({ limit: '100', ...(cursor ? { cursor } : {}) }).toString();
    // Use the same browser TLS policy and cookies as the account page.
    const data = await auth.evaluate(async (href) => {
      const response = await fetch(href, { credentials: 'same-origin' });
      if (!response.ok) return null;
      return (await response.json()).data;
    }, url.href);
    if (!data) throw new Error('authoritative_directory_failed');
    directory.push(
      ...data.items.map((item) => ({ device_id: item.device_id, online: item.online })),
    );
    cursor = data.next_cursor;
    if (cursor && seenCursors.has(cursor)) throw new Error('directory_cursor_repeated');
    seenCursors.add(cursor);
  } while (cursor);
  const expected = config.expected_devices || results.map((item) => item.device_id);
  const online = new Set(directory.filter((item) => item.online).map((item) => item.device_id));
  const missing = expected.filter((id) => !online.has(id));
  if (missing.length) throw new Error('authoritative_devices_not_online');
  console.log(
    JSON.stringify({
      passed: true,
      role: config.role,
      devices: results,
      authoritative: {
        at: Date.now(),
        expected: expected.length,
        online: online.size,
        missing,
        devices: directory,
      },
    }),
  );
} catch (error) {
  console.log(
    JSON.stringify({
      passed: false,
      role: config.role,
      phase,
      index,
      error: error.name,
      devices: results,
      error_code: /^[A-Za-z0-9_]{1,80}$/.test(error.message) ? error.message : undefined,
      diagnostics,
      form_labels: await auth
        ?.locator('label')
        .allTextContents()
        .catch(() => []),
      form_buttons: await auth
        ?.locator('form button')
        .allTextContents()
        .catch(() => []),
    }),
  );
  process.exitCode = 1;
} finally {
  await browser?.close();
}
