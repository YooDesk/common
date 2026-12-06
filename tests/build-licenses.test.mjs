import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat, cp, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { collectLicenses, packageRoot } from '../build-licenses.mjs';

const run = promisify(execFile);
const frontend = fileURLToPath(new URL('..', import.meta.url));

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'gateway-license-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function fixture(root, path, name, version, text = version) {
  const directory = join(root, path);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version, license: 'MIT' }));
  if (text !== null) await writeFile(join(directory, 'LICENSE'), text);
}

test('nested and scoped source files belong to the nearest installed package', () => {
  assert.equal(packageRoot('node_modules/url/node_modules/punycode/punycode.js'), 'node_modules/url/node_modules/punycode');
  assert.equal(packageRoot('node_modules/a/node_modules/@scope/b/index.js'), 'node_modules/a/node_modules/@scope/b');
  assert.equal(packageRoot('node_modules\\a\\node_modules\\b\\index.js'), 'node_modules/a/node_modules/b');
  assert.equal(packageRoot('packages/transport/index.js'), null);
  assert.equal(packageRoot('(disabled):node_modules/object-inspect/util.inspect'), null);
  assert.throws(() => packageRoot('../node_modules/a/index.js'));
  assert.throws(() => packageRoot('node_modules/a/../../escape'));
});

test('distinct nested versions retain their own notices and stale output is replaced', async (t) => {
  const root = await temporary(t);
  await fixture(root, 'node_modules/punycode', 'punycode', '1.0.0');
  await fixture(root, 'node_modules/url/node_modules/punycode', 'punycode', '2.0.0');
  const destination = join(root, 'licenses');
  await mkdir(destination);
  await writeFile(join(destination, 'obsolete-license'), 'stale');
  const inputs = ['node_modules/punycode/a.js', 'node_modules/url/node_modules/punycode/b.js', 'node_modules/punycode/c.js'];
  const manifest = await collectLicenses(inputs, root, destination);
  assert.equal(manifest.length, 2);
  assert.deepEqual(manifest.map((item) => item.version).sort(), ['1.0.0', '2.0.0']);
  assert.equal(new Set(manifest.map((item) => item.directory)).size, 2);
  for (const item of manifest)
    assert.equal(await readFile(join(destination, item.directory, 'LICENSE'), 'utf8'), item.version);
  assert.equal((await readdir(destination)).includes('obsolete-license'), false);
  assert.equal((await readdir(root)).some((name) => name.startsWith('.browser-licenses-')), false);
});

test('missing notices or invalid identity preserve the previous complete snapshot', async (t) => {
  const root = await temporary(t);
  const destination = join(root, 'licenses');
  await mkdir(destination);
  await writeFile(join(destination, 'modules.json'), 'previous');
  await fixture(root, 'node_modules/broken', 'broken', '1.0.0', null);
  await assert.rejects(collectLicenses(['node_modules/broken/index.js'], root, destination), /Missing browser/);
  assert.equal(await readFile(join(destination, 'modules.json'), 'utf8'), 'previous');
  await writeFile(join(root, 'node_modules/broken/package.json'), '{}');
  await assert.rejects(collectLicenses(['node_modules/broken/index.js'], root, destination), /Invalid dependency/);
  assert.deepEqual(await readdir(destination), ['modules.json']);
});

test('canonical relative module paths stay confined to the linked installation', async (t) => {
  const root = await temporary(t);
  const installed = join(root, 'shared/node_modules');
  const isolated = join(root, 'frontend');
  await fixture(root, 'shared/node_modules/owned', 'owned', '1.0.0');
  await fixture(root, 'foreign/node_modules/other', 'other', '1.0.0');
  for (const path of ['shared/node_modules/owned/index.js', 'foreign/node_modules/other/index.js'])
    await writeFile(join(root, path), '');
  await mkdir(isolated);
  await symlink(installed, join(isolated, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const destination = join(root, 'licenses');
  const owned = join(installed, 'owned/index.js');
  const manifest = await collectLicenses([relative(isolated, owned), owned, `(disabled):${owned}`], isolated, destination);
  assert.deepEqual(manifest.map((item) => item.package_path), ['node_modules/owned']);
  const previous = await readFile(join(destination, 'modules.json'));
  const foreign = join(root, 'foreign/node_modules/other/index.js');
  for (const input of [foreign, relative(isolated, foreign)]) {
    await assert.rejects(collectLicenses([input], isolated, destination), /escapes installed modules/);
    assert.deepEqual(await readFile(join(destination, 'modules.json')), previous);
  }
});

async function snapshot(path) {
  const result = {};
  async function visit(current) {
    let info;
    try { info = await stat(current); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    result[current] = [info.size, info.mtimeMs];
    if (info.isDirectory()) {
      for (const name of await readdir(current)) await visit(join(current, name));
    } else result[current].push(createHash('sha256').update(await readFile(current)).digest('hex'));
  }
  await visit(path);
  return result;
}

async function isolatedFrontend(root) {
  const isolated = join(root, 'frontend');
  await mkdir(isolated);
  for (const name of ['build.mjs', 'build-licenses.mjs', 'package.json', 'product.json', 'packages'])
    await cp(join(frontend, name), join(isolated, name), { recursive: true });
  await symlink(join(frontend, 'node_modules'), join(isolated, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  await mkdir(join(isolated, 'viewerui'), { recursive: true });
  return isolated;
}

test('real check mode leaves SDK, sourcemaps, adapter and notice directory untouched', async (t) => {
  const root = await temporary(t);
  const isolated = await isolatedFrontend(root);
  const options = { cwd: isolated, timeout: 30000 };
  await run(process.execPath, ['build.mjs'], options);
  const paths = [join(isolated, 'dist'), join(isolated, 'viewerui/transport.js'), join(isolated, 'artifacts/browser-licenses')];
  const before = await Promise.all(paths.map(snapshot));
  await run(process.execPath, ['build.mjs', '--check'], options);
  assert.deepEqual(await Promise.all(paths.map(snapshot)), before);
});

test('real isolated build attributes nested modules and replaces old notice files', async (t) => {
  const root = await temporary(t);
  const isolated = await isolatedFrontend(root);
  const destination = join(isolated, 'artifacts/browser-licenses');
  await mkdir(destination, { recursive: true });
  await writeFile(join(destination, 'obsolete'), 'stale');
  await run(process.execPath, ['build.mjs'], { cwd: isolated, timeout: 30000 });
  const manifest = JSON.parse(await readFile(join(destination, 'modules.json'), 'utf8'));
  assert.ok(manifest.some((item) => item.package_path.includes('/node_modules/')));
  assert.ok(manifest.some((item) => item.name === 'punycode'));
  for (const item of manifest) {
    const source = JSON.parse(await readFile(join(frontend, item.package_path, 'package.json'), 'utf8'));
    assert.equal(item.name, source.name);
    assert.equal(item.version, source.version);
    for (const name of item.files)
      assert.deepEqual(await readFile(join(destination, item.directory, name)), await readFile(join(frontend, item.package_path, name)));
  }
  assert.equal((await readdir(destination)).includes('obsolete'), false);
});
