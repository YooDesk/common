"""产品显示名称和图标只读取品牌 JSON；派生资源必须与该输入的摘要一致。"""
from pathlib import Path
import hashlib
import json
import os
import re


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

    def binary(self, component):
        if component != 'connector':
            raise ValueError('Only Connector is an Android child executable')
        return 'connector-http'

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
