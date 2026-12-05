"""使用 runner 已验证的私有动作归档，检出父仓库固定的公共子模块版本。"""
from pathlib import Path
import os
import re
import shutil
import subprocess


def materialize(workspace, source, revision):
    workspace, source = Path(workspace).resolve(), Path(source).resolve()
    if not re.fullmatch(r'[0-9a-f]{40}', revision):
        raise ValueError('Shared action must be pinned to a full commit SHA')
    entries = subprocess.check_output(
        ['git', '-C', str(workspace), 'ls-tree', 'HEAD', '--', 'frontend'],
        universal_newlines=True).splitlines()
    if len(entries) != 1 or not entries[0].startswith('160000 commit '):
        raise ValueError('Consumer must declare frontend as a pinned Git submodule')
    expected = entries[0].split()[2]
    if expected != revision:
        raise ValueError('Shared action revision differs from the Git submodule pointer')
    destination = (workspace / 'frontend').resolve()
    if destination.parent != workspace or destination == source:
        raise ValueError('Invalid shared checkout destination')
    destination.mkdir(exist_ok=True)
    if any(destination.iterdir()):
        raise ValueError('Shared checkout destination must be empty')
    for entry in source.iterdir():
        if entry.name in ('.git', 'node_modules', 'dist', 'artifacts', '__pycache__'):
            continue
        target = destination / entry.name
        if entry.is_symlink():
            raise ValueError('Shared source cannot contain symbolic links')
        if entry.is_dir():
            shutil.copytree(str(entry), str(target))
        else:
            shutil.copy2(str(entry), str(target))
    print('Shared implementation revision: ' + revision)


if __name__ == '__main__':
    materialize(os.environ['GITHUB_WORKSPACE'], os.environ['COMMON_ACTION_PATH'],
                os.environ['COMMON_ACTION_REF'])
