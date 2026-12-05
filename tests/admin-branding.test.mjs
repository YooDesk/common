import { productName } from './product-id.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('administration translations use the configured name in every language', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { documentElement: { dataset: { productId: 'fixture-admin', productName: 'Custom <&> Client' } } },
  });
  try {
    const { t, setLanguage } = await import('../admin/assets/saas_i18n.js');
    for (const language of ['zh-CN', 'zh-TW', 'en']) {
      setLanguage(language);
      assert.ok(t('{product}远程控制').includes('Custom <&> Client'));
      assert.ok(t('登录 {product}').includes('Custom <&> Client'));
      assert.ok(!t('{product}远程控制').includes(productName));
    }
    delete document.documentElement.dataset.productName;
    assert.throws(() => t('{product}远程控制'), /product.json/);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else delete globalThis.document;
  }
});

test('update metadata cannot override the configured administration brand', async () => {
  const source = await readFile(new URL('../admin/assets/saas.js', import.meta.url), 'utf8');
  assert.ok(!source.includes('update.product_name'));
});
