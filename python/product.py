"""产品显示名称和图标只读取品牌 JSON；派生资源必须与该输入的摘要一致。"""
from pathlib import Path
import hashlib
import json
import os
import re
import subprocess


ROOT = Path(__file__).resolve().parents[1]
ICON_TYPES = {'.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon'}


class Product:
    @classmethod
    def load(cls, path=None):
        result = cls()
        result.file = Path(path or os.environ.get('PRODUCT_BRAND_FILE') or ROOT / 'product.json').resolve(strict=True)
        if result.file.stat().st_size > 65536:
            raise ValueError('Product definition exceeds 64 KiB')
        value = json.loads(result.file.read_text(encoding='utf-8'))
        if value.get('schema_version') != 1 or not re.fullmatch(r'[a-z][a-z0-9-]{0,31}', value.get('product_id', '')):
            raise ValueError('Invalid product identity')
        for field in ('display_name', 'publisher', 'version'):
            text = value.get(field)
            if not isinstance(text, str) or not text.strip() or any(ord(character) < 32 for character in text):
                raise ValueError('Invalid product ' + field)
        result.id, result.name, result.publisher = value['product_id'], value['display_name'], value['publisher']
        if len(result.name) > 80:
            raise ValueError('Product display name exceeds 80 characters')
        relative = Path(value['logo'])
        if relative.is_absolute() or relative.anchor or '..' in relative.parts:
            raise ValueError('Product icon must remain inside the brand directory')
        result.logo = (result.file.parent / relative).resolve(strict=True)
        result.logo.relative_to(result.file.parent)
        if result.logo.suffix not in ICON_TYPES or not 0 < result.logo.stat().st_size <= 1024 * 1024:
            raise ValueError('Invalid product icon')
        result.directory_name = re.sub(r'[\\/:*?"<>|]', '-', result.name)
        return result

    def verify_windows_binary(self, binary):
        command = (
            '[Console]::OutputEncoding = [Text.Encoding]::UTF8; '
            '[Diagnostics.FileVersionInfo]::GetVersionInfo($env:BRAND_CHECK_BINARY) | '
            'Select-Object ProductName,CompanyName,InternalName | ConvertTo-Json -Compress'
        )
        binary = Path(binary).resolve()
        actual = json.loads(subprocess.check_output(
            ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', command],
            env=dict(os.environ, BRAND_CHECK_BINARY=str(binary))).decode('utf-8'))
        expected = {'ProductName': self.name, 'CompanyName': self.publisher, 'InternalName': self.id}
        if actual != expected:
            raise ValueError(f'{binary.name}: embedded Windows product metadata does not match the build brand')

    def verify_executable_identity(self, binary):
        identity = f'\0executable:{self.id}\0{self.name}\0'.encode('utf-8')
        if identity not in Path(binary).read_bytes():
            raise ValueError(f'{Path(binary).name}: embedded executable identity does not match the build brand')

    def verify_plugin_identity(self, binary):
        identity = f'\0product:{self.id}\0{self.name}\0'.encode('utf-8')
        if identity not in Path(binary).read_bytes():
            raise ValueError(f'{Path(binary).name}: embedded plugin identity does not match the build brand')

    def verify_wasm_identity(self, data):
        def read_size(offset, limit):
            value = 0
            for shift in range(0, 35, 7):
                if offset >= limit:
                    break
                byte = data[offset]
                offset += 1
                value |= (byte & 127) << shift
                if byte < 128 and value <= 0xffffffff:
                    return value, offset
            raise ValueError('Invalid WebAssembly section length')

        if not data.startswith(b'\0asm\x01\0\0\0'):
            raise ValueError('Invalid WebAssembly header')
        offset = 8
        identities = []
        while offset < len(data):
            section_id = data[offset]
            length, offset = read_size(offset + 1, len(data))
            end = offset + length
            if end > len(data):
                raise ValueError('Invalid WebAssembly section length')
            if section_id == 0:
                name_length, start = read_size(offset, end)
                name_end = start + name_length
                if name_end > end:
                    raise ValueError('Invalid WebAssembly custom section name')
                if data[start:name_end] == b'product-identity':
                    identities.append(json.loads(data[name_end:end]))
            offset = end
        if identities != [{'product_id': self.id, 'display_name': self.name}]:
            raise ValueError('Embedded WebAssembly identity does not match the build brand')

    def inputs(self):
        return {'definition': hashlib.sha256(self.file.read_bytes()).hexdigest(),
                'logo': hashlib.sha256(self.logo.read_bytes()).hexdigest()}

    def icons(self):
        directory = ROOT.parent / 'artifacts/branding'
        manifest = json.loads((directory / 'manifest.json').read_text(encoding='utf-8'))
        if manifest['inputs'] != self.inputs():
            raise ValueError('Brand resources are stale: run python ci/prepare_branding.py')
        result = {}
        for kind, record in manifest['files'].items():
            name = record['name']
            if Path(name).name != name:
                raise ValueError('Invalid generated brand resource name')
            path = directory / name
            if hashlib.sha256(path.read_bytes()).hexdigest() != record['sha256']:
                raise ValueError('Generated brand resource checksum mismatch')
            result[kind] = path
        if set(result) != {'ico', 'png', 'icns'}:
            raise ValueError('Incomplete generated brand resources')
        return result
