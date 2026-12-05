import { mkdir, copyFile, cp } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('.', import.meta.url));

export async function stageBrowser(kind, destination = 'browser') {
  const entries = {
    desk: [],
    rdp: ['rdp.js'],
    ssh: ['ssh.js', 'ssh.js.LEGAL.txt', 'xterm.css', 'xterm-LICENSE.txt'],
    vnc: ['vnc.js', 'noVNC-LICENSE.txt'],
    webservice: ['desktop-workspace.js', 'recording.js', 'recording-writer.js'],
  };
  if (!Object.hasOwn(entries, kind)) throw new Error('Unknown browser component');
  await mkdir(destination, { recursive: true });
  for (const name of entries[kind]) {
    await copyFile(join(root, 'assets/viewers', name), join(destination, name));
  }
  if (kind === 'desk') await cp(join(root, 'packages/desk'), destination, { recursive: true });
  if (kind === 'rdp') await cp(join(root, 'assets/ironrdp'), join(destination, 'ironrdp'), { recursive: true });
}
