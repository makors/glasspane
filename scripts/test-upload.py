"""Exercise the local snapshot upload protocol without touching a real image."""
from http.client import HTTPConnection
import json
from pathlib import Path
import struct
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import serve


class UploadTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.addCleanup(setattr, serve, 'ROOT', serve.ROOT)
        serve.ROOT = directory.name
        self.target = Path(directory.name, 'state', 'glasspane-state.bin')
        self.server = serve.ThreadingHTTPServer(('127.0.0.1', 0), serve.Handler)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True).start()

    def upload(self, data, start=None, token='a', image='12ab'):
        headers = {'X-Glasspane-Image-Id': image, 'X-Glasspane-Memory-Size': '8388608'}
        if start is not None:
            headers['Content-Range'] = f'bytes {start}-{start + len(data) - 1}/64'
            headers['X-Glasspane-Upload'] = token * 32
        client = HTTPConnection(*self.server.server_address, timeout=5)
        try:
            client.request('POST', '/upload-state', data, headers)
            return client.getresponse().status
        finally:
            client.close()

    def test_save(self):
        header = struct.pack('<4I', 0x86768676, 6, 64, 0)
        old = header + bytes(48)
        new = header + bytes(range(48))
        self.assertEqual(self.upload(old), 200)
        self.assertEqual(self.upload(b'x' * 32, 0), 400)
        self.assertEqual(self.upload(new[:32], 0), 202)
        self.assertEqual(self.upload(new[40:], 40), 400)
        self.assertEqual(self.upload(new[32:], 32, image='ffff'), 400)
        self.assertEqual(self.upload(new[:24], 0, token='b'), 202)
        self.assertEqual(self.upload(new[24:], 24), 400)
        self.assertEqual(self.target.read_bytes(), old)
        self.assertEqual(self.upload(new[24:48], 24, token='b'), 202)
        self.assertEqual(self.upload(new[48:], 48, token='b'), 200)
        self.assertEqual(self.upload(new[48:], 48, token='b'), 400)
        self.assertEqual(self.target.read_bytes(), new)
        meta = json.loads(Path(str(self.target) + '.meta.json').read_text())
        self.assertEqual(meta, {'image_id': '12ab', 'memory_size': 8388608})


if __name__ == '__main__':
    unittest.main()
