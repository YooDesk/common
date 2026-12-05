import { readFile, readdir, access } from 'node:fs/promises';
import { spawn } from 'node:child_process';

let monorepo = false;
try {
  await access(new URL('../web-service/Cargo.toml', import.meta.url));
  monorepo = true;
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const files = [];
for (const name of (await readdir(new URL('tests/', import.meta.url))).sort()) {
  if (!name.endsWith('.test.mjs')) continue;
  const source = await readFile(new URL('tests/' + name, import.meta.url), 'utf8');
  if (!monorepo && /\.\.\/\.\.\/(?:web-service|connector|scripts|gateway)\//.test(source)) {
    console.log('Host-source integration suite requires the monorepo: ' + name);
    continue;
  }
  files.push('tests/' + name);
}
const child = spawn(process.execPath, ['--test', ...files], {stdio: 'inherit'});
child.on('error', error => { console.error(error); process.exitCode = 1; });
child.on('exit', (code, signal) => { process.exitCode = signal ? 1 : code; });
