"""Stage shared browser assets without keeping copies in consumers."""
from pathlib import Path
import shutil


ROOT = Path(__file__).resolve().parents[1]


def stage_browser(destination, kind):
    destination = Path(destination)
    destination.mkdir(parents=True, exist_ok=True)
    if kind == 'desk':
        shutil.copytree(ROOT / 'packages/desk', destination, dirs_exist_ok=True)
        return
    names = {
        'rdp': ('rdp.js',),
        'ssh': ('ssh.js', 'xterm.css', 'xterm-LICENSE.txt', 'ssh.js.LEGAL.txt'),
        'vnc': ('vnc.js', 'noVNC-LICENSE.txt'),
    }
    for name in names[kind]:
        shutil.copy2(ROOT / 'assets/viewers' / name, destination / name)
    if kind == 'rdp':
        shutil.copytree(ROOT / 'assets/ironrdp', destination / 'ironrdp', dirs_exist_ok=True)
