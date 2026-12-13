"""Exercise named and default installation without a Windows image."""
import json
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest


class CheckpointTest(unittest.TestCase):
    def test_install(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            scripts = root / 'scripts'
            scripts.mkdir()
            script = scripts / 'install-state.py'
            shutil.copyfile(Path(__file__).with_name(script.name), script)
            images = root / 'images'
            images.mkdir()
            manifest = images / 'manifest.json'
            manifest.write_text(json.dumps({'image_id': 'disk1'}))
            raw = root / 'sample.bin'
            metadata = root / 'sample.bin.meta.json'
            info = json.dumps({'state': [16777216]}).encode()
            raw.write_bytes(struct.pack('<IIII', 0x86768676, 6, 16 + len(info), len(info)) + info)

            def install(*args, success=True):
                result = subprocess.run([sys.executable, script, '--source', raw, *args],
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode == 0, success, result.stderr)
                return json.loads(manifest.read_text())

            default = install()
            self.assertEqual(default['state_url'], 'images/win10/state.bin.zst')
            self.assertEqual(default['memory_size'], 16777216)
            original = (root / default['state_url']).read_bytes()
            install('--checkpoint', 'note', success=False)
            metadata.write_text(json.dumps({'image_id': 'other'}))
            install('--checkpoint', 'note', success=False)
            metadata.write_text(json.dumps({'image_id': 'disk1', 'memory_size': 1}))
            install('--checkpoint', 'note', success=False)
            metadata.write_text(json.dumps({'image_id': 'disk1'}))
            for invalid in ('', '../note', 'with space', 'a' * 49):
                install('--checkpoint', invalid, success=False)
            self.assertEqual(json.loads(manifest.read_text()), default)
            named = install('--checkpoint', 'note')
            entry = named.pop('checkpoints')['note']
            self.assertEqual(named, default)
            self.assertEqual((root / default['state_url']).read_bytes(), original)
            self.assertEqual(entry['image_id'], 'disk1')
            self.assertEqual(entry['state_url'], 'images/win10/checkpoint-note.bin.zst')
            restored = subprocess.check_output(['zstd', '-dc', root / entry['state_url']])
            self.assertEqual(restored, raw.read_bytes())
            self.assertEqual(install()['checkpoints']['note'], entry)


if __name__ == '__main__':
    unittest.main()
