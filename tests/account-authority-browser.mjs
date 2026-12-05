// 真实浏览器确认/IdP重定向/回调；只报告状态，不输出cookie、code、state或令牌。
import { chromium } from 'playwright';
import { createInterface } from 'node:readline';
import { mkdtemp, rm, chmod } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { interceptCommittedAccountAck, observeAccountResponses } from './account-authority-helpers.mjs';

const { product_id: productId } = JSON.parse(readFileSync(process.env.PRODUCT_BRAND_FILE || new URL('../product.json', import.meta.url), 'utf8'));
const rootPath = `/${productId}`;
const journalKey = `${rootPath}/browser-refresh-v1`;
let phase = 'launch';
let browser;
let privateState;
const responses = [];
const observe = (page) => observeAccountResponses(page, responses);
const launch = () => chromium.launch({
  ...(process.env.REMOTE_ACCESS_QA_BROWSER ? { executablePath: process.env.REMOTE_ACCESS_QA_BROWSER } : { channel: 'chromium' }),
  headless: true,
  args: [`--ignore-certificate-errors-spki-list=${process.env.ACCOUNT_QA_SPKI}`],
});
let cspBlocked = false;
try {
  browser = await launch();
  const context = await browser.newContext();
  let blockedGlobalRequests = 0;
  const blockGlobal = async (target) => {
    if (process.env.ACCOUNT_QA_BLOCK_ORIGIN)
      await target.route(`${process.env.ACCOUNT_QA_BLOCK_ORIGIN}/**`, async (route) => {
        blockedGlobalRequests++;
        await route.abort();
      });
  };
  await blockGlobal(context);
  let page = await context.newPage();
  observe(page);
  page.on('console', (message) => {
    if (message.type() === 'error' && /Content Security Policy|form-action/.test(message.text()))
      cspBlocked = true;
  });
  let pageErrors = 0;
  page.on('pageerror', () => pageErrors++);
  const expireAndReload = async (event) => {
    const control = createInterface({ input: process.stdin });
    const changed = new Promise((resolve) => control.once('line', resolve));
    console.log(JSON.stringify({ event }));
    await changed;
    control.close();
    await page.reload();
  };
  if (process.env.ACCOUNT_QA_FLOW === 'browser') {
    phase = 'browser_login';
    await page.goto(process.env.ACCOUNT_QA_AUTH_URL);
    await page.getByRole('button', { name: '使用身份提供方登录' }).click();
    await page.waitForURL(`**${rootPath}/account/`);
    if ((await page.locator('[data-account-name]').innerText()) !== '测试账号')
      throw new Error('browser identity');
    privateState = await mkdtemp(join(tmpdir(), 'gateway-account-state-'));
    const statePath = join(privateState, 'state.json');
    const state = await context.storageState({ path: statePath });
    await chmod(statePath, 0o600);
    if (
      !state.cookies.some(
        (cookie) =>
          /^__Host-.+_account_session$/.test(cookie.name) &&
          cookie.path === '/' &&
          cookie.secure &&
          cookie.httpOnly &&
          cookie.sameSite === 'Lax' &&
          cookie.expires > Date.now() / 1000 &&
          cookie.domain === new URL(process.env.ACCOUNT_QA_AUTH_URL).hostname,
      )
    )
      throw new Error('persistent browser cookie');
    // A new browser process reads the explicit disk snapshot; this tests state
    // export/restore, not the browser's automatic native-profile persistence.
    await browser.close();
    browser = await launch();
    const resumed = await browser.newContext({ storageState: statePath });
    await rm(privateState, { recursive: true, force: true });
    privateState = undefined;
    await blockGlobal(resumed);
    page = await resumed.newPage();
    observe(page);
    page.on('pageerror', () => pageErrors++);
    phase = 'browser_resumed';
    await page.goto(new URL(`${rootPath}/account/`, process.env.ACCOUNT_QA_AUTH_URL).href);
    const valid = await page.evaluate(async (base) => {
      const response = await fetch(`${base}/api/v2/browser/session/`);
      const body = await response.json();
      return (
        response.ok &&
        typeof body.data?.session?.user_id === 'string' &&
        typeof body.data?.csrf_token === 'string'
      );
    }, rootPath);
    if (!valid) throw new Error('resumed cookie session');
    phase = 'browser_refresh';
    const refreshed = await page.evaluate(async (base) => {
      const sessionResponse = await fetch(`${base}/api/v2/browser/session/`);
      const previous = (await sessionResponse.json()).data;
      const rid = crypto.randomUUID().replaceAll('-', '');
      const post = (path, form) =>
        fetch(`${base}/api/v2/browser/${path}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'X-Browser-Refresh': '1',
          },
          body: new URLSearchParams(form),
        });
      const prepared = await post('refresh/', { request_id: rid, csrf: previous.csrf_token });
      // 不读取准备响应体，证明ACK恢复不依赖返回的CSRF或凭据。
      await prepared.body.cancel();
      const pendingRead = await fetch(`${base}/api/v2/browser/session/`);
      const ack = await post('refresh/ack/', { request_id: rid });
      await ack.body.cancel();
      const retry = await post('refresh/ack/', { request_id: rid });
      const currentResponse = await fetch(`${base}/api/v2/browser/session/`);
      const current = (await currentResponse.json()).data;
      return (
        prepared.status === 200 &&
        pendingRead.status === 401 &&
        ack.status === 200 &&
        retry.status === 200 &&
        currentResponse.status === 200 &&
        previous.session.session_id === current.session.session_id &&
        previous.session.hard_expires_at === current.session.hard_expires_at
      );
    }, rootPath);
    if (!refreshed) throw new Error('browser refresh or ACK recovery');
    await page.reload();
    await page.waitForFunction(
      () => document.querySelector('[data-account-session-status]')?.textContent === '登录有效',
    );
    if (process.env.ACCOUNT_QA_CLIENT === '1') {
      phase = 'client_automatic_multitab';
      const second = await resumed.newPage();
      observe(second);
      second.on('pageerror', () => pageErrors++);
      await second.goto(new URL(`${rootPath}/account/`, page.url()).href);
      await second.waitForFunction(
        () => document.querySelector('[data-account-session-status]')?.textContent === '登录有效',
      );
      let prepares = 0;
      resumed.on('request', (request) => {
        if (new URL(request.url()).pathname.endsWith('/browser/refresh/')) prepares++;
      });
      const control = createInterface({ input: process.stdin });
      const changed = new Promise((resolve) => control.once('line', resolve));
      console.log(JSON.stringify({ event: 'ready_for_refresh' }));
      await changed;
      control.close();
      await Promise.all([page.reload(), second.reload()]);
      for (const target of [page, second]) {
        await target.waitForURL(`**${rootPath}/account/`);
        await target.waitForFunction(
          () => document.querySelector('[data-account-session-status]')?.textContent === '登录有效',
        );
      }
      if (prepares !== 1) throw new Error('automatic renewal was not coordinated');
      await page.waitForFunction(key => !localStorage.getItem(key), journalKey);
      await second.close();
      phase = 'client_ack_lost_and_reload';
      const fault = await interceptCommittedAccountAck(resumed, page, new URL(page.url()).origin, productId);
      phase = 'client_ack_wait_commit';
      await Promise.all([fault.committed, expireAndReload('ready_for_ack_fault')]);
      phase = 'client_ack_journal_after_commit';
      // journal只允许原RID与时间；认证Cookie/CSRF不进入持久区。
      const safeJournal = await page.evaluate((key) => {
        const raw = localStorage.getItem(key);
        const item = JSON.parse(raw);
        return Object.keys(item).sort().join(',') === 'id,started,v';
      }, journalKey);
      if (!safeJournal) throw new Error('client journal credential boundary');
      // End the faulted page and its network requests before restarting the
      // authority; retain context cookies and the recovery journal.
      phase = 'client_faulted_page_close';
      await page.close();
      await fault.dispose();
      const restartControl = createInterface({ input: process.stdin });
      const restarted = new Promise((resolve) => restartControl.once('line', resolve));
      console.log(JSON.stringify({ event: 'ready_for_restart' }));
      await restarted;
      restartControl.close();
      page = await resumed.newPage();
      observe(page);
      page.on('pageerror', () => pageErrors++);
      phase = 'client_recovery_navigation';
      await page.goto(new URL(`${rootPath}/account/`, process.env.ACCOUNT_QA_AUTH_URL).href);
      phase = 'client_recovery_account_url';
      await page.waitForURL(`**${rootPath}/account/`);
      phase = 'client_recovery_active_status';
      await page.waitForFunction(
        (key) =>
          document.querySelector('[data-account-session-status]')?.textContent === '登录有效' &&
          !localStorage.getItem(key),
        journalKey,
      );
    }
    if (process.env.ACCOUNT_QA_OFFLINE === '1' || process.env.ACCOUNT_QA_CLIENT === '1') {
      phase = 'client_pending_before_logout';
      const ackPath = `**${rootPath}/api/v2/browser/refresh/ack/`;
      await resumed.route(ackPath, (route) => route.abort());
      const prepared = page.waitForResponse((response) =>
        new URL(response.url()).pathname.endsWith('/browser/refresh/'),
      );
      const [pending] = await Promise.all([prepared, expireAndReload('ready_for_pending_logout')]);
      if (pending.status() !== 200) throw new Error('pending prepare');
      await page.waitForFunction(key => localStorage.getItem(key), journalKey);
    }
    phase = 'browser_logout';
    if (process.env.ACCOUNT_QA_OFFLINE === '1') {
      const control = createInterface({ input: process.stdin });
      const disconnected = new Promise((resolve) => control.once('line', resolve));
      console.log(JSON.stringify({ event: 'ready_for_offline' }));
      await disconnected;
      control.close();
      const result = page.waitForResponse((response) =>
        new URL(response.url()).pathname.endsWith('/browser/logout/'),
      );
      await page.getByRole('button', { name: '退出当前会话' }).click();
      if (
        (await result).status() !== 202 ||
        !(await page.locator('p').innerText()).includes('中央撤销待确认')
      )
        throw new Error('offline revocation status');
      const remaining = await resumed.cookies();
      if (
        remaining.some((cookie) => cookie.name.startsWith(`__Host-${productId}_account_`)) ||
        blockedGlobalRequests !== 0
      )
        throw new Error('offline local cookie clear');
      await resumed.close();
      if (pageErrors !== 0) throw new Error('offline browser page errors');
      console.log(JSON.stringify({ passed: true, phase: 'offline_browser_closed', pageErrors }));
    } else {
      await page.getByRole('button', { name: '退出当前会话' }).click();
      await page.waitForURL(`**${rootPath}/account/login/`);
      const denied = await page.goto(new URL(`${rootPath}/api/v2/browser/session/`, page.url()).href);
      if (denied?.status() !== 401 || pageErrors !== 0 || blockedGlobalRequests !== 0)
        throw new Error('browser session revocation or unexpected direct Global access');
      console.log(JSON.stringify({ passed: true, phase: 'browser_logged_out', pageErrors }));
    }
  } else {
    phase = 'consent';
    await page.goto(process.env.ACCOUNT_QA_AUTH_URL);
    const name = await page.locator('strong').innerText();
    if (name !== '<script>不可信设备名</script>') throw new Error('escaped device name');
    const cookies = await context.cookies();
    if (!cookies.some((cookie) => cookie.secure && cookie.httpOnly && cookie.sameSite === 'Lax'))
      throw new Error('browser binding cookie flags');
    phase = 'oidc_callback';
    await page.locator('#confirm_submit').click();
    await page.waitForURL(`**${rootPath}/account/`);
    if (new URL(page.url()).search || pageErrors !== 0) throw new Error('callback isolation');
    await page.locator('[data-account-name]').waitFor();
    console.log(JSON.stringify({ passed: true, phase: 'complete', pageErrors }));
  }
} catch {
  console.log(JSON.stringify({ passed: false, phase, cspBlocked, responses }));
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (privateState) await rm(privateState, { recursive: true, force: true });
}
