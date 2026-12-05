import { mkdir, mkdtemp, readFile, readdir, copyFile, writeFile, rename, rm, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve, isAbsolute, relative } from 'node:path';

// The last node_modules segment owns the input, including nested/scoped copies.
export function packageRoot(input) {
  if (input.startsWith('(disabled):')) return null;
  const parts = input.replaceAll('\\', '/').split('/');
  const index = parts.lastIndexOf('node_modules');
  if (index === -1) return null;
  if (parts[0] !== 'node_modules' || parts.some((part) => part === '..' || part === '.'))
    throw new Error(`Dependency input escapes frontend: ${input}`);
  const length = parts[index + 1]?.startsWith('@') ? 2 : 1;
  const name = parts.slice(index + 1, index + 1 + length);
  if (name.length !== length || name.some((part) => !part))
    throw new Error(`Invalid dependency input: ${input}`);
  return parts.slice(0, index + 1 + length).join('/');
}

export async function collectLicenses(inputs, frontend, destination) {
  frontend = resolve(frontend);
  destination = resolve(destination);
  await mkdir(dirname(destination), { recursive: true });
  // Cleanup is restricted to this invocation's freshly created directory.
  const temporary = await mkdtemp(join(dirname(destination), '.browser-licenses-'));
  const prepared = join(temporary, 'prepared');
  const previous = join(temporary, 'previous');
  let canClean = true;
  try {
    await mkdir(prepared);
    const roots = new Set();
    let installed;
    for (let input of inputs) {
      if (input.startsWith('(disabled):')) continue;
      // esbuild canonicalizes junction/symlink module roots. Accept only the
      // actual installation this frontend points to, not arbitrary external input.
      const normalized = input.replaceAll('\\', '/');
      if (normalized.split('/').includes('node_modules') &&
          (isAbsolute(input) || !normalized.startsWith('node_modules/'))) {
        installed ??= await realpath(join(frontend, 'node_modules'));
        const local = relative(installed, await realpath(resolve(frontend, input)));
        if (isAbsolute(local) || local === '..' || local.startsWith('../') || local.startsWith('..\\'))
          throw new Error(`Dependency input escapes installed modules: ${input}`);
        input = `node_modules/${local.replaceAll('\\', '/')}`;
      }
      const root = packageRoot(input);
      if (root) roots.add(root);
    }
    const manifest = [];
    for (const root of [...roots].sort()) {
      const directory = join(frontend, root);
      const metadata = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
      if (typeof metadata.name !== 'string' || typeof metadata.version !== 'string' ||
          !/^(@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/.test(metadata.name) ||
          !/^[A-Za-z0-9._+-]+$/.test(metadata.version))
        throw new Error(`Invalid dependency identity: ${root}`);
      const files = (await readdir(directory, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && /^(license|licence|copying|notice)/i.test(entry.name))
        .map((entry) => entry.name).sort();
      if (!files.length) throw new Error(`Missing browser module license: ${root}`);
      const key = createHash('sha256').update(root).digest('hex');
      const folder = `module-${key}`;
      const target = join(prepared, folder);
      await mkdir(target);
      for (const name of files) await copyFile(join(directory, name), join(target, name));
      manifest.push({ name: metadata.name, version: metadata.version, license: metadata.license,
        package_path: root, directory: folder, files });
    }
    await writeFile(join(prepared, 'modules.json'), JSON.stringify(manifest, null, 2) + '\n');
    let moved = false;
    try { await rename(destination, previous); moved = true; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    canClean = !moved;
    try {
      await rename(prepared, destination);
      canClean = true;
    } catch (error) {
      if (moved) {
        try { await rename(previous, destination); canClean = true; }
        catch (rollback) {
          throw new AggregateError([error, rollback], `License output rollback failed; previous files retained in ${previous}`);
        }
      }
      throw error;
    }
    return manifest;
  } finally {
    if (canClean) await rm(temporary, { recursive: true, force: true });
  }
}
