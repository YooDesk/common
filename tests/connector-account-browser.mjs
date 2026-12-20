import { chromium } from 'playwright';
import { productID } from './product-id.mjs';
import { randomUUID } from 'node:crypto';
import { fixtureMessages } from './fixture-messages.mjs';
import { verifyPlaywrightFixtureDownload } from './fixture-download.mjs';
import { connectorDiagnostics } from './connector-diagnostics.mjs';
const messages = fixtureMessages(process.stdin);
let browser;
let phase = 'startup';
let networkFailure = 'none';
const diagnostics = connectorDiagnostics();
try {
  const config = JSON.parse((await messages.next()).value);
  browser = await chromium.launch({channel:'chromium',headless:true,args:[`--ignore-certificate-errors-spki-list=${config.spki}`]});
  const context = await browser.newContext();
  context.on('requestfailed', request => {
    networkFailure = request.failure()?.errorText?.match(/ERR_[A-Z_]+/)?.[0] || 'other';
  });
  if (config.resource_lease_probe === '1') await context.addInitScript(() => {
    window.__qaNativeFetch = window.fetch.bind(window);
    window.__qaNativeWebSocket = window.WebSocket;
  });
  diagnostics.observeContext(context, config.connector);
  const page = await context.newPage();
  const auth = await context.newPage();
  page.setDefaultTimeout(9000);
  auth.setDefaultTimeout(9000);
  const status = async () => page.evaluate(async () => (await fetch('/api/admin/saas/desktop', {headers:{'x-connector-admin-page':'1'}})).json());
  phase = 'local_page';
  await page.goto(config.connector, {waitUntil:'domcontentloaded',timeout:12000});
  if (config.local_password) {
    phase = 'connector_local_settings';
    await page.locator('#local-protocols').waitFor();
    await page.waitForFunction(() => !document.querySelector('#local-protocols').disabled);
    const vncSwitch = page.locator('[data-protocol="vnc"]');
    await vncSwitch.uncheck();
    await page.waitForFunction(() => !document.querySelector('#local-protocols').disabled);
    await page.reload({waitUntil:'domcontentloaded'});
    await page.waitForFunction(() => !document.querySelector('#local-protocols').disabled);
    if (await vncSwitch.isChecked()) throw new Error('protocol setting not persisted');
    await vncSwitch.check();
    await page.waitForFunction(() => !document.querySelector('#local-protocols').disabled);
    const rotated = randomUUID();
    await page.locator('#password').fill(rotated);
    const savedPassword = page.waitForResponse(response => response.url().endsWith('/api/admin/local-settings') && response.request().method() === 'POST');
    await page.locator('#save-password').click();
    if ((await savedPassword).status() !== 200) throw new Error('password save failed');
    await page.waitForFunction(() => !document.querySelector('#save-password').disabled);
    if (await page.locator('#password').inputValue() !== rotated) throw new Error('saved local password not readable');
    config.local_password = rotated;
  }
  phase = 'browser_login';
  await auth.goto(config.origin+`/${productID}/account/login/`);
  await auth.getByLabel('邮箱',{exact:true}).fill(config.email);
  await auth.getByLabel('密码',{exact:true}).fill(config.password);
  await auth.getByRole('button',{name:'邮箱登录',exact:true}).click();
  await auth.waitForURL(`**/${productID}/account/`);
  phase = 'connector_consent';
  const [consent] = await Promise.all([
    context.waitForEvent('page', {timeout: 15000}),
    page.locator('#account-name').click(),
  ]);
  const link = page.locator('#authorization-link');
  await link.waitFor();
  await consent.waitForURL(await link.getAttribute('href'), {timeout: 15000});
  phase = 'connector_consent_approve';
  await consent.locator('form button[type=submit]').click();
  phase = 'connector_consent_return';
  await consent.waitForURL(`**/${productID}/account/`, {timeout: 15000});
  await consent.close();
  await page.bringToFront();
  phase = 'connector_directory';
  await page.waitForFunction(() => document.querySelector('#account-name').title.includes('点击退出登录'));
  if (!(await status()).has_account) throw new Error('missing account');
  phase = 'open_connector_devices';
  await page.locator('#nav-devices').click();
  phase = 'refresh_connector_devices';
  await page.locator('#refresh-devices').click();
  phase = 'render_connector_devices';
  await page.locator('.device-row').first().waitFor();
  phase = 'manage_connector_device';
  const managed = page.locator('.device-row[data-device-key="id:managed-fixture"]');
  if (!(await managed.getByRole('button', {name:'连接', exact:true}).isDisabled())) throw new Error('offline device can be connected');
  await managed.getByRole('button', {name:'修改备注'}).click();
  await page.locator('#remark-input').fill('Connector test remark');
  phase = 'manage_connector_remark_save';
  await page.locator('#remark-save').click();
  phase = 'manage_connector_remark_commit';
  await page.locator('#remark-dialog').waitFor({ state: 'hidden' });
  phase = 'manage_connector_remark_observe';
  await managed.getByText('Connector test remark').waitFor();
  phase = 'manage_connector_delete';
  const confirmation = page.waitForEvent('dialog').then(dialog => dialog.accept());
  await Promise.all([confirmation, managed.getByRole('button', {name:'删除设备'}).click()]);
  phase = 'manage_connector_delete_observe';
  await managed.waitFor({state:'detached'});
  phase = 'download_navigation';
  await auth.goto(config.origin + `/${productID}/account/`);
  await auth.locator('a[href$="/downloads/"]').click();
  await auth.waitForURL(`**/${productID}/downloads/`);
  if (await auth.locator('.download-card').count() !== 8) throw new Error('missing platform cards');
  phase = 'device_remark';
  await auth.goto(config.origin + `/${productID}/account/`);
  await auth.locator('.device-actions summary').first().click();
  await auth.locator('.device-actions input[name=remark]:visible').fill('browser regression');
  await auth.locator('.device-actions button[value=remark]').click();
  await auth.waitForURL(`**/${productID}/account/`);
  await auth.locator('.device-platform').filter({hasText:'browser regression'}).waitFor();
  if (config.local_password) {
    phase = 'guest_viewer_launch';
    const guestContext = await browser.newContext();
    if (config.resource_lease_probe === '1') await guestContext.addInitScript(() => {
      window.__qaNativeFetch = window.fetch.bind(window);
      window.__qaNativeWebSocket = window.WebSocket;
    });
    diagnostics.observeContext(guestContext);
    const guest = await guestContext.newPage();
    guest.setDefaultTimeout(12000);
    let vncStreamClosed = false;
    guest.on('websocket', socket => {
      if (new URL(socket.url()).pathname.includes('/webclient/vnc/')) {
        socket.on('close', () => { vncStreamClosed = true; });
      }
    });
    const device = (await status()).device_id;
    const guestLaunch = (config.viewer_origin || config.origin)+`/${productID}/webclient/vnc/?`+new URLSearchParams({
      gateway:'1',guest:'1',device_id:device,transport:config.viewer_transport || 'wss',
      ...(config.resource_lease_probe === '1' ? {viewer:'1'} : {}),
    });
    const viewerClaims = async (page, navigate) => {
      const [response] = await Promise.all([page.waitForResponse(response =>
        new URL(response.url()).pathname === `/${productID}/transport/session/` &&
        response.request().method() === 'POST' && response.status() === 201), navigate()]);
      const {data} = await response.json();
      const claims = JSON.parse(Buffer.from(data.session.grant.split('.')[1], 'base64url').toString('utf8'));
      if (claims.aud !== 'raccess-session-v3' || claims.viewer_rate?.v !== 1 || !claims.session_id)
        throw new Error('Expected v3 Viewer grant');
      return claims;
    };
    const initialViewer = config.viewer_origin && process.env.CONNECTOR_TEST_VIEWER_IDENTITY === '1'
      ? await viewerClaims(guest, () => guest.goto(guestLaunch))
      : (await guest.goto(guestLaunch), null);
    if (!config.viewer_origin) await guest.locator('#gateway-launch-status').waitFor({state:'hidden'});
    const guestView=config.viewer_origin ? guest : guest.frameLocator('iframe[sandbox~="allow-scripts"]');
    phase = 'guest_password_handler_ready';
    await guestView.locator('#login-form[data-ready="1"]').waitFor();
    if (config.resource_lease_probe === '1') await guest.evaluate(async (productID) => {
      // Install the native-resource probe only after the production shim is ready.
      await (await import(`/${productID}/transport/viewer.js`)).attachViewer(productID);
      const Routed = window.WebSocket;
      window.WebSocket = class extends Routed {
        constructor(url, protocols) {
          const address = new URL(url, location.href);
          if (address.pathname.startsWith(`/${productID}/webclient/vnc/`))
            return new window.__qaNativeWebSocket(url, protocols);
          super(url, protocols);
        }
      };
    }, productID);
    phase = 'guest_wrong_local_password';
    await guestView.locator('#credential').fill('incorrect');
    await guestView.locator('#login-form button[type=submit]').click();
    try {
      await guestView.locator('#login-error').filter({hasText:'incorrect local access password'}).waitFor();
    } catch {
      if (config.resource_lease_probe === '1') {
        const category = await guestView.locator('#login-error').evaluate(element => {
          const text = element.textContent || '';
          const known = [
            ['dynamically imported module', 'module_fetch'],
            ['Failed to fetch', 'network_fetch'],
            ['incorrect local access password', 'wrong_password'],
            ['访问验证已过期', 'expired'], ['unauthenticated', 'unauthenticated'],
            ['invalid origin', 'origin'], ['invalid credential', 'credential'],
            ['CSRF', 'csrf'], ['csrf', 'csrf'], ['required', 'required'],
            ['JSON', 'json'], ['Unexpected token', 'json'], ['HTTP 403', 'http403'],
            ['HTTP 503', 'http503'], ['unavailable', 'unavailable'],
            ['pending', 'pending'], ['rejected', 'rejected'], ['failed', 'failed'],
            ['访问密码', 'local_password_cn'], ['密码', 'password_cn'],
            ['连接', 'connection_cn'], ['会话', 'session_cn'],
            ['缺少', 'missing_cn'], ['invalid', 'invalid'], ['timeout', 'timeout'],
            ['HTTP', 'http_other'], ['fetch', 'fetch'], ['closed', 'closed'],
            ['not', 'not_other'], ['Unsupported', 'unsupported'],
          ];
          return known.find(([match]) => text.includes(match))?.[1] || (text ? 'other' : 'empty');
        });
        phase += '_' + category;
      }
      throw new Error('local password rejection not observed');
    }
    phase = 'guest_correct_local_password';
    await guestView.locator('#credential').fill(config.local_password);
    await guestView.locator('#login-form button[type=submit]').click();
    await guestView.locator('#login').waitFor({state:'hidden'});
    phase = 'guest_vnc_active';
    try {
      await guestView.locator('#status[data-state=active]').waitFor({state:'attached'});
    } catch {
      throw new Error('guest VNC did not become active');
    }
    phase = 'guest_vnc_wait';
    if (config.viewer_origin) {
      const selected = await guest.evaluate(async () => (await window[`${document.documentElement.dataset.productId}-transport-ready`]).state);
      const requested = config.viewer_transport || 'wss';
      if (selected.path !== (requested === 'wss' ? 'websocket' : requested) || selected.attempts.length !== 1)
        throw new Error('Explicit viewer transport was not honored');
      if (selected.path === 'websocket' && selected.pair.local !== 'websocket')
        throw new Error('WebSocket selected pair missing');
    }
    console.log(JSON.stringify({phase}));
    if (!JSON.parse((await messages.next()).value).greeting) throw new Error('VNC handshake not observed');
    if (config.resource_lease_probe === '1') {
      phase = 'viewer_slow_resource';
      await guest.evaluate((path) => {
        window.__qaSlowResource = window.__qaNativeFetch(path).then(async response => {
          if (!response.ok) throw new Error('slow resource status');
          await response.body?.cancel();
        });
        window.__qaSlowResource.catch(() => {});
      }, `/${productID}/webclient/assets/vnc.js?qa_slow=1`);
      console.log(JSON.stringify({phase}));
      if (!JSON.parse((await messages.next()).value).blocked) throw new Error('resource preparation not blocked');
      phase = 'viewer_parallel_resource';
      const fastStatus = await guest.evaluate(async (path) => {
        const response = await window.__qaNativeFetch(path);
        const status = response.status;
        await response.body?.cancel();
        return status;
      }, `/${productID}/webclient/assets/vnc.js?qa_fast=1`);
      if (fastStatus !== 200) { phase += '_status_' + fastStatus; throw new Error('parallel resource status'); }
      console.log(JSON.stringify({phase}));
      if (!JSON.parse((await messages.next()).value).released) throw new Error('independent resource was not observed');
      await guest.evaluate(() => window.__qaSlowResource);
      phase = 'viewer_lease_before';
      console.log(JSON.stringify({phase}));
      if (!JSON.parse((await messages.next()).value).tracked) throw new Error('direct upgrade not registered');
      await new Promise(resolve => setTimeout(resolve, 1500));
      phase = 'viewer_explicit_keepalive';
      await guest.evaluate(async () => {
        const product = document.documentElement.dataset.productId;
        const bootstrap = await (await window.__qaNativeFetch(`/${product}/transport/session/`)).json();
        const response = await window.__qaNativeFetch(`/${product}/transport/keepalive/`, {
          method: 'POST', credentials: 'same-origin',
          headers: { 'X-CSRF-Token': bootstrap.data.csrf_token, [`X-${product}-Viewer-Page`]: bootstrap.data.page_id },
        });
        if (response.status !== 204) throw new Error('real viewer keepalive rejected');
      });
      phase = 'viewer_lease_after';
      console.log(JSON.stringify({phase}));
      if (!JSON.parse((await messages.next()).value).advanced) throw new Error('real Native/permit/database lease did not advance');
      if (vncStreamClosed || await guestView.locator('#status').getAttribute('data-state') !== 'active')
        throw new Error('renewal closed the original VNC connection');
    }
    if (config.viewer_origin && config.check_long_stream === '1') {
      phase = 'guest_vnc_stream_lifetime';
      await new Promise(resolve => setTimeout(resolve, 32000));
      if (vncStreamClosed) throw new Error('VNC WebSocket closed during idle session');
      if (await guestView.locator('#status').getAttribute('data-state') !== 'active') throw new Error('VNC session stopped');
    }
    if (initialViewer) {
      phase = 'guest_viewer_identity';
      const canonical = guest.url();
      const unchanged = claims => claims.session_id === initialViewer.session_id &&
        claims.viewer_rate.from_viewer_bytes_per_second === initialViewer.viewer_rate.from_viewer_bytes_per_second &&
        claims.viewer_rate.to_viewer_bytes_per_second === initialViewer.viewer_rate.to_viewer_bytes_per_second;
      if (!unchanged(await viewerClaims(guest, () => guest.reload())))
        throw new Error('Viewer refresh replaced its SID or rate');
      const reopened = await guestContext.newPage();
      if (!unchanged(await viewerClaims(reopened, () => reopened.goto(canonical))))
        throw new Error('Canonical Viewer URL replaced its SID or rate');
      const distinct = await guestContext.newPage();
      if ((await viewerClaims(distinct, () => distinct.goto(guestLaunch))).session_id === initialViewer.session_id)
        throw new Error('Independent Viewer launch reused another SID');
      console.log(JSON.stringify({phase, refresh_preserved: true, canonical_preserved: true, independent_launch: true}));
    }
    await guestContext.close();
    if (config.ssh_fixture || config.ssh_host) {
      phase = 'guest_ssh_launch';
      const sshContext = await browser.newContext();
      diagnostics.observeContext(sshContext);
      const ssh = await sshContext.newPage();
      ssh.setDefaultTimeout(12000);
      const sshNavigation = await ssh.goto((config.viewer_origin || config.origin)+`/${productID}/webclient/ssh/?`+new URLSearchParams({
        gateway:'1',guest:'1',device_id:device,transport:config.viewer_transport || 'wss',
      }));
      if (!config.viewer_origin) await ssh.locator('#gateway-launch-status').waitFor({state:'hidden'});
      const sshView=config.viewer_origin ? ssh : ssh.frameLocator('iframe[sandbox~="allow-scripts"]');
      if (!sshNavigation?.ok()) throw new Error('SSH viewer HTTP '+sshNavigation?.status());
      phase = 'guest_ssh_password_handler';
      await sshView.locator('#login-form[data-ready="1"]').waitFor();
      await sshView.locator('#credential').fill(config.local_password);
      await sshView.locator('#login-form button[type=submit]').click();
      phase = 'guest_ssh_local_password';
      await sshView.locator('#login').waitFor({state:'hidden'});
      phase = 'guest_ssh_host_key';
      await sshView.locator('#ssh-challenge[open]').waitFor();
      await sshView.locator('#challenge-submit').click();
      phase = 'guest_ssh_target_password';
      await sshView.locator('#auth-method:visible').selectOption('password');
      await sshView.locator('#ssh-password').fill(config.ssh_host ? config.rdp_password : 'protocol-password');
      await sshView.locator('#challenge-submit').click();
      phase = 'guest_ssh_terminal';
      await sshView.locator('#status[data-state=active]').waitFor({state:'attached'});
      if (config.ssh_host) {
        phase = 'guest_sftp_list';
        await sshView.locator('#files-toggle').click();
        await sshView.locator('#sftp-dock').waitFor();
        // Gateway-mode HTTP is carried inside the authenticated WSS tunnel,
        // so native browser response events cannot observe the SFTP listing.
        await sshView.locator('#breadcrumbs button[aria-current=location]').waitFor();
        phase = 'guest_sftp_transfer';
        const name = `${productID}-smoke-${randomUUID()}.txt`;
        const content = Buffer.from('SFTP integration fixture\n');
        const entry = sshView.locator('#remote-files li').filter({hasText:name});
        try {
          await sshView.locator('#file-upload').setInputFiles({name,mimeType:'text/plain',buffer:content});
          try { await entry.waitFor(); } catch { throw new Error('SFTP upload: '+await sshView.locator('#transfers').textContent()+' '+await sshView.locator('#file-error').textContent()); }
          if ((await entry.locator('small').textContent()) !== `${content.length} B`)
            throw new Error('SFTP fixture size changed before download');
          const downloaded = ssh.waitForEvent('download', { timeout: 10000 });
          await verifyPlaywrightFixtureDownload(downloaded,
            () => entry.locator('.entry-name').click({ timeout: 10000, noWaitAfter: true }), content,
            { timeoutMs: 10000, cancelOwner: () => sshContext.close() });
        } finally {
          if (await entry.count()) {
            await entry.locator('.entry-action').last().click();
            await sshView.locator('#file-action button[type=submit]').click();
            await entry.waitFor({state:'detached'});
          }
        }
      }
      await sshContext.close();
    }
    const viewerProtocols = config.resource_lease_probe === '1' || config.sftp_only === '1' ? [] : config.require_desk === '1' && !config.rdp_desktop_port ? ['desk'] : ['rdp', 'desk'];
    for (const protocol of viewerProtocols) {
      phase = `guest_${protocol}_password_screen`;
      const viewerContext = await browser.newContext();
      diagnostics.observeContext(viewerContext);
      const viewer = await viewerContext.newPage();
      const viewerErrors = [];
      viewer.on('pageerror', error => viewerErrors.push(error.message));
      viewer.on('response', response => {
        if (response.status() >= 400) viewerErrors.push(response.status() + ' ' + new URL(response.url()).pathname);
      });
      viewer.setDefaultTimeout(12000);
      await viewer.goto((config.viewer_origin || config.origin)+`/${productID}/webclient/${protocol}/?`+new URLSearchParams({
        gateway:'1',guest:'1',device_id:device,transport:config.viewer_transport || 'wss',
        ...(protocol === 'rdp' ? {viewer:'1',target:'local-rdp'} : {}),
      }));
      if (!config.viewer_origin) await viewer.locator('#gateway-launch-status').waitFor({state:'hidden'});
      const viewerView=config.viewer_origin ? viewer : viewer.frameLocator('iframe[sandbox~="allow-scripts"]');
      await viewerView.locator('#credential').waitFor();
      if (protocol === 'rdp') {
        phase = 'guest_rdp_password_handler';
        try { await viewerView.locator('#login-form[data-ready="1"]').waitFor(); }
        catch { throw new Error('RDP initialization: ' + viewerErrors.join('; ')); }
        await viewerView.locator('#credential').fill(config.local_password);
        await viewerView.locator('#login-form button[type=submit]').click();
        phase = 'guest_rdp_local_password';
        await viewerView.locator('#login').waitFor({state:'hidden'});
        await viewerView.locator('#connect').click();
        await viewerView.locator('#rdp-username').fill(config.rdp_username || 'rdp-fixture');
        await viewerView.locator('#rdp-password').fill(config.rdp_password || 'isolated-rdp-password');
        await viewerView.locator('#rdp-credentials-form button[type=submit]').click();
        phase = 'guest_rdp_x224_tls';
        try {
          await viewerView.locator('#rdp-certificate[open]').waitFor();
        } catch {
          throw new Error((await viewerView.locator('#status').textContent()) + ': ' + (await viewerView.locator('#message').textContent()));
        }
        if (config.rdp_desktop_port) {
          phase = 'guest_rdp_desktop';
          await viewerView.locator('#rdp-certificate-accept').click();
          await viewerView.locator('#status[data-state=active]').waitFor({state:'attached',timeout:25000});
          await (config.viewer_origin ? viewer : viewer.frames().find(frame=>frame.parentFrame())).waitForFunction(() => {
            const canvas = document.querySelector('#rdp-screen');
            const context = canvas.getContext('2d');
            if (!context || !canvas.width || !canvas.height) return false;
            const pixels = context.getImageData(0,0,canvas.width,canvas.height).data;
            return pixels.some((value,index) => index%4 !== 3 && value !== 0);
          },undefined,{timeout:20000});
        } else {
          await viewerView.locator('#rdp-certificate-reject').click();
          await viewerView.locator('#rdp-certificate:not([open])').waitFor({state:'attached'});
        }
      }
      if (protocol === 'desk' && config.require_desk === '1') {
        phase = 'guest_desk_decoded_frame';
        const wire = [];
        viewer.on('websocket', socket => {
          const path = new URL(socket.url()).pathname;
          const state = { endpoint: path.split('/').filter(Boolean).at(-1), received: 0 };
          wire.push(state);
          socket.on('framereceived', () => { state.received++; });
          socket.on('socketerror', error => {
            state.error = String(error).match(/(?:response code|status code)[: ]+(\d{3})/i)?.[1] ?? true;
          });
          socket.on('close', () => { state.closed = true; });
        });
        await viewerView.locator('#credential').fill(config.local_password);
        await viewerView.locator('#login-form button[type=submit]').click();
        try {
          const deskFrame = config.viewer_origin ? viewer : await viewer.locator('iframe[sandbox~="allow-scripts"]').elementHandle().then(iframe => iframe.contentFrame());
          await deskFrame.waitForFunction(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.decodedFrames > 0);
        } catch {
          const diagnostics = await viewerView.locator('body').evaluate(() => {
            const desk = window[document.documentElement.dataset.productId + '-desk-diagnostics'] || {};
            return Object.fromEntries([
              'codecConfigured', 'codecSupported', 'binaryMessages', 'videoMessages',
              'keyframes', 'decodedFrames', 'lastDecodeError', 'lastChunkError', 'firstFrameDiag',
            ].map(key => [key, desk[key] ?? null]));
          });
          throw new Error('Desk did not decode a frame: ' + JSON.stringify({ diagnostics, wire }));
        }
      }
      await viewerContext.close();
    }
  }
  if (config.reconnect === '1') {
    phase = 'connector_reconnect';
    console.log(JSON.stringify({phase}));
    if (!JSON.parse((await messages.next()).value).reconnected) throw new Error('Connector did not reattach');
  }
  phase = 'expire_access';
  console.log(JSON.stringify({phase}));
  await messages.next();
  if (config.local_password) {
    phase = 'expired_access_directory_refresh';
    const result = page.waitForResponse(response => response.url().includes('/saas/desktop/result?request_id='));
    await page.locator('#refresh-devices').click();
    if (!(await (await result).json()).success) throw new Error('expired access did not renew');
  }
  phase = 'expired_access_logout';
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#account-name').click();
  await page.waitForFunction(async () => !(await (await fetch('/api/admin/saas/desktop',{headers:{'x-connector-admin-page':'1'}})).json()).has_account);
  phase = 'device_delete';
  auth.once('dialog', dialog => dialog.accept());
  await auth.locator('[data-device-delete] button').click();
  await auth.locator('.device-card').waitFor({state:'detached'});
  phase = 'password_change';
  await auth.locator('a[href$="/password/change/"]').click();
  await auth.locator('#old_password').fill(config.password);
  await auth.locator('#new_password').fill('test-8ab');
  await auth.locator('button[type=submit]').click();
  await auth.waitForURL(`**/${productID}/account/login/`);
  await auth.locator('input[name=email]').fill(config.email);
  await auth.locator('input[name=password]').fill('test-8ab');
  await auth.locator('.email-panel button[type=submit]').first().click();
  await auth.waitForURL(`**/${productID}/account/`);
  if (diagnostics.snapshot().pageErrors || diagnostics.snapshot().localErrors) throw new Error('unexpected local errors');
  console.log(JSON.stringify({phase:'complete',passed:true}));
} catch (error) {
  if (phase === 'manage_connector_delete') {
    const reason = ['intercepts pointer events','not enabled','not stable','not visible','detached','strict mode violation','waiting for scheduled navigations','dialog'].find(text => error.message.includes(text));
    phase += '_' + (reason?.replaceAll(' ', '_') || error.name);
  }
  console.log(JSON.stringify({phase,passed:false,error:'connector_account_validation_failed_'+networkFailure,...diagnostics.snapshot()}));
  process.exitCode = 1;
} finally {
  await browser?.close();
  messages.close();
}
