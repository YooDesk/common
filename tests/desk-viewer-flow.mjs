import assert from 'node:assert/strict';

// 用真实网页检查自动连接、工具栏占位和权限切换；通过测试自己的 WS 引用制造断线。
export async function verifyViewerFlow(page) {
  await page.waitForFunction(() => window[document.documentElement.dataset.productId + '-desk-diagnostics']?.decodedFrames > 0);
  const displays = await page.evaluate(() => ({
    options: Array.from(document.querySelectorAll('#display option'), e => ({id: e.value, label: e.textContent})),
    hidden: document.querySelector('.display-picker').hidden,
    selected: document.getElementById('display').value,
  }));
  displays.options.forEach((option, index) => assert.match(option.label, new RegExp('^显示器' + (index + 1) + '\\(\\d+\\*\\d+\\)$')));
  assert.equal(displays.hidden, displays.options.length <= 1);
  assert(displays.options.some(option => option.id === displays.selected), '隐藏选项后仍保留真实显示器ID');
  await page.mouse.move(4, 300);
  await page.waitForFunction(() => document.getElementById('toolbar').classList.contains('auto-hidden'));
  assert.equal(await page.locator('#connection-info').isVisible(), false);
  const tiltedPin = await page.locator('#toolbar-pin').evaluate(e => getComputedStyle(e, '::before').transform);
  const layout = await page.evaluate(() => {
    const toolbar = document.getElementById('toolbar');
    const stage = document.getElementById('stage');
    const rect = stage.getBoundingClientRect();
    return {
      second: toolbar.querySelectorAll(':scope > button')[1].id,
      hint: !!document.querySelector('.hint'),
      manual: !!document.querySelector('#connect, #disconnect, #readonly'),
      padding: getComputedStyle(stage).padding,
      full: rect.width === innerWidth && rect.height === innerHeight,
    };
  });
  assert.deepEqual(layout, {second: 'toolbar-pin', hint: false, manual: false, padding: '0px', full: true});
  await page.mouse.move(4, 3);
  await page.locator('#brand').hover();
  assert.equal(await page.locator('#connection-info').isVisible(), true);
  await page.locator('#toolbar-pin').click();
  await page.mouse.move(4, 300);
  await page.waitForTimeout(1700);
  assert.equal(await page.locator('#toolbar').evaluate(e => e.classList.contains('auto-hidden')), false);
  assert.equal(await page.locator('#connection-info').isVisible(), false);
  const fixedPin = await page.locator('#toolbar-pin').evaluate(e => getComputedStyle(e, '::before').transform);
  assert.notEqual(tiltedPin, fixedPin, '固定状态须有图钉方向变化');
  assert.equal(await page.locator('#toolbar-drag').isEnabled(), true);
  const toolbarBefore = await page.locator('#toolbar').boundingBox();
  const handle = await page.locator('#toolbar-drag').boundingBox();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 + 40, handle.y + handle.height / 2 + 70, {steps: 8});
  await page.mouse.up();
  const toolbarAfter = await page.locator('#toolbar').boundingBox();
  assert(toolbarAfter.y > toolbarBefore.y + 50, '固定时仍可拖动工具栏');
  await page.mouse.move(4, 300);
  await page.waitForTimeout(1700);
  assert.equal(await page.locator('#toolbar').evaluate(e => e.classList.contains('auto-hidden')), false);
  let writes = 0;
  const count = request => { if (/\/(input|clipboard|endpoint)\/$/.test(new URL(request.url()).pathname) && request.method() === 'POST') writes += 1; };
  const original = await page.evaluate(() => window[document.documentElement.dataset.productId + '-desk-diagnostics'].sessionId);
  await page.evaluate(() => {window.__deskModeStream = window.__deskTestStream;});
  let creates = 0;
  const countCreates = request => {if (request.method() === 'POST' && /\/desk\/api\/v2\/sessions\/$/.test(new URL(request.url()).pathname)) creates += 1;};
  page.on('request', countCreates);
  await page.selectOption('#mode', 'view');
  await page.waitForFunction(() => window[document.documentElement.dataset.productId + '-desk-diagnostics'].readOnly && !window[document.documentElement.dataset.productId + '-desk-diagnostics'].modePending);
  assert.equal(await page.evaluate(() => window[document.documentElement.dataset.productId + '-desk-diagnostics'].sessionId), original);
  await page.waitForTimeout(300);
  page.on('request', count);
  await page.locator('#screen').focus();
  await page.mouse.move(240, 260);
  await page.mouse.click(240, 260);
  await page.mouse.wheel(0, 300);
  await page.keyboard.press('Control+V');
  await page.keyboard.type('view-only-check');
  await page.waitForTimeout(600);
  page.off('request', count);
  assert.equal(writes, 0, '只看不能发输入或剪贴板/扩展写请求');
  assert.equal(await page.evaluate(() => window[document.documentElement.dataset.productId + '-desk-diagnostics'].readOnly), true);
  const viewId = await page.evaluate(() => window[document.documentElement.dataset.productId + '-desk-diagnostics'].sessionId);
  await page.selectOption('#mode', 'control');
  await page.waitForFunction(() => !window[document.documentElement.dataset.productId + '-desk-diagnostics'].readOnly && !window[document.documentElement.dataset.productId + '-desk-diagnostics'].modePending);
  assert.equal(await page.evaluate(() => window[document.documentElement.dataset.productId + '-desk-diagnostics'].sessionId), viewId);
  assert.equal(await page.evaluate(() => window.__deskModeStream === window.__deskTestStream && window.__deskTestStream.readyState === WebSocket.OPEN), true, '视频WS必须保持同一个连接');
  page.off('request', countCreates);
  assert.equal(creates, 0, '模式切换不得创建新会话');
  assert.equal(await page.evaluate(() => window[document.documentElement.dataset.productId + '-desk-diagnostics'].readOnly), false);
  await page.mouse.click(240, 260);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'screen', '点击画面后键盘应进入远程控制');
  const before = await page.evaluate(() => ({id: window[document.documentElement.dataset.productId + '-desk-diagnostics'].sessionId, frames: window[document.documentElement.dataset.productId + '-desk-diagnostics'].decodedFrames}));
  await page.evaluate(() => window.__deskTestStream.close());
  await page.waitForFunction(before => window[document.documentElement.dataset.productId + '-desk-diagnostics'].sessionId && window[document.documentElement.dataset.productId + '-desk-diagnostics'].sessionId !== before.id && window[document.documentElement.dataset.productId + '-desk-diagnostics'].decodedFrames > before.frames, before);
  await page.context().setOffline(true);
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await page.waitForTimeout(500);
  await page.context().setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(() => document.getElementById('status').dataset.state === 'active' && !!window[document.documentElement.dataset.productId + '-desk-diagnostics'].sessionId);
  return {autoConnected: true, autoReconnected: true, networkRecovered: true, viewOnlyNoInput: true, modeSwitch: true, modeSwitchWithoutReconnect: true, pinOrientation: true, overlayToolbar: true, toolbarAutoHide: true, brandTelemetry: true};
}
