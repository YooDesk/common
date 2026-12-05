import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { collectLicenses } from './build-licenses.mjs';
// --check：只比较产物是否与已提交内容一致，不写文件、不生成许可证目录。
// CI 用它在构建前发现嵌入页面的适配器漂移。
const checkOnly = process.argv.includes('--check');
const viewerOutput = 'viewerui/transport.js';
const workerOutput = 'viewerui/resource-worker.js';
const productFile = process.env.PRODUCT_BRAND_FILE || new URL('./product.json', import.meta.url);
const { product_id: productID } = JSON.parse(await readFile(productFile, 'utf8'));
if (typeof productID !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(productID)) {
  throw new Error('Invalid product ID in browser build definition');
}
const sdk = await build({
  entryPoints: ['packages/transport/index.js'],
  outfile: 'dist/sdk.js',
  write: !checkOnly,
  bundle: true,
  format: 'iife',
  globalName: `globalThis[${JSON.stringify(`${productID}-transport-sdk`)}]`,
  platform: 'browser',
  target: 'chrome120',
  sourcemap: true,
  metafile: true,
  inject:['./packages/transport/runtime.js'],
  alias: {
    crypto: './packages/transport/browser-crypto.js',
    stream: 'stream-browserify',
    url: 'url/',
    util: 'util/',
  },
});
// 网关交付远程页面适配器；LAN viewer 不加载此 bundle。
const viewer = await build({
  entryPoints: ['packages/transport/viewer.js'],
  outfile: checkOnly ? undefined : viewerOutput,
  write: !checkOnly,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome120',
  minify: true,
  metafile: true,
  inject: ['./packages/transport/runtime.js'],
  alias: {
    crypto: './packages/transport/browser-crypto.js',
    stream: 'stream-browserify',
    url: 'url/',
    util: 'util/',
  },
});

const worker = await build({
  entryPoints: ['packages/transport/resource-worker.js'],
  outfile: checkOnly ? undefined : workerOutput,
  write: !checkOnly,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome120',
  minify: true,
});

if (checkOnly) {
  if (await readFile(workerOutput, 'utf8').catch(() => null) !== worker.outputFiles[0].text)
    throw new Error(`Embedded resource worker is out of date: run "npm run build" in frontend/ (${workerOutput})`);
  // 产物已按当前源码重新生成在内存中；只与已提交的文件比较字节。
  const committed = await readFile(viewerOutput, 'utf8').catch(() => null);
  const produced = viewer.outputFiles[0].text;
  if (committed === null) throw new Error(`Missing committed adapter: ${viewerOutput}`);
  if (committed !== produced)
    throw new Error(
      `Embedded browser adapter is out of date: run "npm run build" in frontend/ (${viewerOutput})`,
    );
  console.log('embedded browser adapter is up to date');
  process.exit(0);
}

// Collect exact package roots from both shipped bundles into one fresh snapshot.
await collectLicenses(
  [...Object.keys(sdk.metafile.inputs), ...Object.keys(viewer.metafile.inputs)],
  process.cwd(),
  resolve('artifacts/browser-licenses'),
);
