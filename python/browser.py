"""Stage shared browser assets without keeping copies in consumers."""
from pathlib import Path
import gzip
import hashlib
import json
import shutil


ROOT = Path(__file__).resolve().parents[1]


def unsigned_leb128(value):
    result = bytearray()
    while value >= 128:
        result.append((value & 127) | 128)
        value >>= 7
    result.append(value)
    return bytes(result)


def brand_ironrdp(directory, product):
    wasm_name, gzip_name = 'ironrdp_bg.wasm', 'ironrdp_bg.wasm.gz'
    manifest = directory / 'source.json'
    provenance = json.loads(manifest.read_text(encoding='utf-8'))
    inputs = {name: (directory / name).read_bytes() for name in (wasm_name, gzip_name)}
    hashes = {name: hashlib.sha256(data).hexdigest() for name, data in inputs.items()}
    if any(provenance['files'][name] != digest for name, digest in hashes.items()):
        raise ValueError('IronRDP WebAssembly input checksum mismatch')
    original = inputs[wasm_name]
    if not original.startswith(b'\0asm\x01\0\0\0') or gzip.decompress(inputs[gzip_name]) != original:
        raise ValueError('Invalid or inconsistent IronRDP WebAssembly input')
    section_name = b'product-identity'
    section = unsigned_leb128(len(section_name)) + section_name + json.dumps(
        {'product_id': product.id, 'display_name': product.name}, ensure_ascii=False,
        separators=(',', ':'),
    ).encode('utf-8')
    data = original + b'\0' + unsigned_leb128(len(section)) + section
    product.verify_wasm_identity(data)
    outputs = {wasm_name: data, gzip_name: gzip.compress(data, mtime=0)}
    for name, content in outputs.items():
        (directory / name).write_bytes(content)
        provenance['files'][name] = hashlib.sha256(content).hexdigest()
    provenance['unbranded_wasm_files'] = hashes
    manifest.write_text(json.dumps(provenance, indent=2) + '\n', encoding='utf-8')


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
