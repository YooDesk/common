from pathlib import Path
import importlib.util
import subprocess
import tempfile
import unittest


spec = importlib.util.spec_from_file_location('shared_checkout', Path(__file__).with_name('checkout.py'))
checkout = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checkout)


class CheckoutTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.workspace = self.root / 'workspace'
        self.source = self.root / 'source'
        self.workspace.mkdir()
        self.source.mkdir()
        self.revision = 'a' * 40
        self.git('init', '-q')
        self.git('config', 'user.name', 'Fixture')
        self.git('config', 'user.email', 'fixture@example.invalid')
        self.git('update-index', '--add', '--cacheinfo', '160000,' + self.revision + ',frontend')
        self.git('commit', '-qm', 'Pin fixture')
        (self.source / 'product.json').write_text('{}', encoding='utf-8')

    def git(self, *arguments):
        return subprocess.check_output(['git', '-C', str(self.workspace), *arguments], text=True).strip()

    def test_materializes_only_the_pinned_revision_and_preserves_clean_parent(self):
        (self.source / 'node_modules').mkdir()
        (self.source / 'node_modules/cache').write_text('ignored', encoding='utf-8')
        checkout.materialize(self.workspace, self.source, self.revision)
        self.assertTrue((self.workspace / 'frontend/product.json').is_file())
        self.assertFalse((self.workspace / 'frontend/node_modules').exists())
        self.assertEqual(self.git('status', '--porcelain'), '')

    def test_rejects_an_action_pin_different_from_the_gitlink(self):
        with self.assertRaisesRegex(ValueError, 'differs'):
            checkout.materialize(self.workspace, self.source, 'b' * 40)
        self.assertFalse((self.workspace / 'frontend').exists())

    def test_never_overwrites_existing_shared_sources(self):
        target = self.workspace / 'frontend'
        target.mkdir()
        (target / 'local.txt').write_text('preserve', encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'empty'):
            checkout.materialize(self.workspace, self.source, self.revision)
        self.assertEqual((target / 'local.txt').read_text(encoding='utf-8'), 'preserve')


if __name__ == '__main__':
    unittest.main()
