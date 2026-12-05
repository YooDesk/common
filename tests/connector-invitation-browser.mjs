import {chromium} from 'playwright';
import assert from 'node:assert/strict';
// Browser-only overrides exercise formatting and navigation without changing saved settings.
import { productID } from './product-id.mjs';

const connectorBase=process.env.CONNECTOR_BASE || 'http://127.0.0.1:19446/';
const deskPath=`/${productID}/webclient/desk/`;
const authority=new URL(connectorBase);
assert.ok(['127.0.0.1','localhost','[::1]'].includes(authority.hostname));
const browser=await chromium.launch();
try {
 for(const disabled of [[],['ssh','rdp','vnc'],['rdp','vnc']]) {
  const context=await browser.newContext({permissions:['clipboard-read','clipboard-write'],ignoreHTTPSErrors:true});
  const page=await context.newPage();
  await page.route('**/api/admin/local-settings',async route=>{
   const response=await route.fetch();const settings=await response.json();
   settings.disabled=disabled;
   await route.fulfill({response,json:settings});
  });
  await page.route('**/api/admin/invitation/create', route=>route.fulfill({json:{token:'i1.'+'a'.repeat(64),temporary_password:'test1234',issued_at:new Date().toISOString(),expires_at:new Date(Date.now()+3600000).toISOString(),protocols:['desk','ssh','rdp','vnc'].filter(protocol=>!disabled.includes(protocol))}}));
  await page.goto(connectorBase);
  await page.waitForFunction(()=>!document.querySelector('#password').disabled);
  await page.locator('#language-select').selectOption('zh-CN');
  await page.locator('#copy-invitation').click();
  await page.locator('#toast').filter({hasText:'邀请信息已复制'}).waitFor();
  const invitation=await page.evaluate(()=>navigator.clipboard.readText());
  assert.ok(invitation.includes('本机IP: '));
  assert.ok(invitation.includes('临时密码：test1234') && invitation.includes('有效期至：'));
  assert.ok(invitation.includes('局域网访问：https://'));
  const urls=invitation.match(/https:\/\/\S+/g)||[];
  assert.ok(urls.every(url=>new URL(url).pathname===deskPath));
  assert.ok(urls.every(url=>new URLSearchParams(new URL(url).hash.slice(1)).get('invite')==='i1.'+'a'.repeat(64)));
  const hint=invitation.split('\n').find(line=>line.startsWith('将'))||'';
  if(disabled.length===3) assert.equal(hint,'');
  else if(disabled.length===2) assert.equal(hint,'将desk替换成ssh，可切换成其他访问协议。');
  else assert.equal(hint,'将desk替换成ssh，rdp，vnc，可切换成其他访问协议。');
  await page.evaluate(()=>{window.open=url=>{window.openedQuickURL=url;return null;};});
  await page.locator('#quick-target').fill('192.0.2.8');
  await page.locator('#quick-connect').click();
  await page.waitForFunction(()=>!!window.openedQuickURL);
  let target=new URL(await page.evaluate(()=>window.openedQuickURL));
  assert.equal(target.origin,'https://192.0.2.8:30443');
  assert.equal(target.pathname,deskPath);
  await page.evaluate(()=>{window.openedQuickURL='';});
  await page.locator('#quick-target').fill('https://192.0.2.8:443');
  await page.locator('#quick-connect').click();
  await page.waitForFunction(()=>!!window.openedQuickURL);
  target=new URL(await page.evaluate(()=>window.openedQuickURL));
  assert.equal(target.origin,'https://192.0.2.8');
  console.log(JSON.stringify({disabled_protocols:disabled.length,invitation_format:true,ip_quick_url:true,explicit_https_port:true}));
  await context.close();
 }
}finally{await browser.close();}
