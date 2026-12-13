#!/usr/bin/env python3
"""Static file server for Glasspane with HTTP Range support."""
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
import os
import re
import sys
import threading
import struct
import json

ROOT = os.path.dirname(os.path.abspath(__file__))
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
BIND = sys.argv[2] if len(sys.argv) > 2 else '127.0.0.1'
UPLOAD_LOCK = threading.Lock()

PRIVATE_PATH_PARTS = {'.git', 'iso', 'build', 'state', '__pycache__'}

class Handler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        '.js': 'text/javascript',
        '.mjs': 'text/javascript',
        '.wasm': 'application/wasm',
        '.zst': 'application/zstd',
        '.iso': 'application/octet-stream',
        '.img': 'application/octet-stream',
        '.json': 'application/json',
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header('Accept-Ranges', 'bytes')
        if self.path.startswith('/assets/'):
            self.send_header('Cache-Control', 'public, max-age=3600')
        else:
            self.send_header('Cache-Control', 'no-cache')
        super().end_headers()

    def range_unsatisfiable(self, size):
        self.send_response(416)
        self.send_header('Content-Range', f'bytes */{size}')
        self.send_header('Content-Length', '0')
        self.end_headers()
        return None

    def path_is_private(self, path):
        rel = os.path.relpath(path, ROOT)
        if rel == os.pardir or rel.startswith(os.pardir + os.sep):
            return True
        parts = [part for part in rel.split(os.sep) if part not in {'', '.'}]
        return bool(set(parts) & PRIVATE_PATH_PARTS) or any(part.startswith('.') for part in parts)

    def send_head(self):
        path = self.translate_path(self.path)
        if self.path_is_private(path):
            self.send_error(403)
            return None
        if os.path.isdir(path) or not os.path.exists(path):
            return super().send_head()

        range_header = self.headers.get('Range')
        if not range_header:
            return super().send_head()

        value = range_header.strip()
        if ',' in value:
            return super().send_head()

        explicit = re.fullmatch(r'bytes=(\d+)-(\d*)', value)
        suffix = re.fullmatch(r'bytes=-(\d+)', value)
        if not explicit and not suffix:
            return super().send_head()

        size = os.path.getsize(path)
        if suffix:
            suffix_length = int(suffix.group(1))
            if suffix_length == 0 or size == 0:
                return self.range_unsatisfiable(size)
            start = max(size - suffix_length, 0)
            end = size - 1
        else:
            start = int(explicit.group(1))
            end = int(explicit.group(2)) if explicit.group(2) else size - 1
            end = min(end, size - 1)

        if start >= size or start > end:
            return self.range_unsatisfiable(size)

        length = end - start + 1
        self.send_response(206)
        self.send_header('Content-Type', self.guess_type(path))
        self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
        self.send_header('Content-Length', str(length))
        self.end_headers()

        f = open(path, 'rb')
        f.seek(start)
        return RangeFile(f, length)

    def do_POST(self):
        if self.client_address[0] not in {'127.0.0.1', '::1'}:
            self.send_error(403)
            return
        if self.path != '/upload-state':
            self.send_error(404)
            return
        try:
            length = int(self.headers.get('Content-Length', ''))
        except ValueError:
            self.send_error(411)
            return

        try:
            with UPLOAD_LOCK:
                complete = self.receive_state(length)
        except (OSError, ValueError):
            self.send_error(400)
            return

        self.send_response(200 if complete else 202)
        self.send_header('Content-Length', '0')
        self.end_headers()

    def receive_state(self, length):
        # Accept older clients that send a complete snapshot in one POST.
        start, total = 0, length
        token = self.headers.get('X-Glasspane-Upload', '')
        if 'Content-Range' in self.headers or token:
            match = re.fullmatch(r'bytes (\d+)-(\d+)/(\d+)', self.headers.get('Content-Range', ''))
            if not match or not re.fullmatch(r'[a-f0-9]{32}', token):
                raise ValueError('missing upload range or id')
            start, end, total = map(int, match.groups())
            if end >= total or end - start + 1 != length:
                raise ValueError('invalid upload range')
        if length <= 0 or (start == 0 and length < 16):
            raise ValueError('invalid upload length')

        image_id = self.headers.get('X-Glasspane-Image-Id', '')
        memory_size = self.headers.get('X-Glasspane-Memory-Size', '')
        identity = (token, total, image_id, memory_size)
        target = os.path.join(ROOT, 'state', 'glasspane-state.bin')
        tmp = target + f'.tmp.{os.getpid()}'
        # Keep a single partial upload. A fresh first part supersedes an
        # abandoned save. Stale tabs cannot append bytes to a newer one.
        if start:
            if getattr(self.server, 'pending_upload', None) != (identity, start):
                raise ValueError('out of order upload')
        else:
            header = self.rfile.read(16)
            if len(header) != 16:
                raise ValueError('short header')
            magic, version, total_length, info_length = struct.unpack('<4I', header)
            if magic != 0x86768676 or version != 6 or total_length != total or info_length > total - 16:
                raise ValueError('invalid v86 state header')
            os.makedirs(os.path.dirname(target), exist_ok=True)

        self.server.pending_upload = None
        complete = start + length == total
        try:
            with open(tmp, 'ab' if start else 'wb') as out:
                if out.tell() != start:
                    raise ValueError('partial state size mismatch')
                remaining = length
                if not start:
                    out.write(header)
                    remaining -= 16
                while remaining:
                    data = self.rfile.read(min(1024 * 1024, remaining))
                    if not data:
                        raise ValueError('truncated upload')
                    out.write(data)
                    remaining -= len(data)
                if complete:
                    out.flush()
                    os.fsync(out.fileno())

            if not complete:
                self.server.pending_upload = (identity, start + length)
                return False

            os.replace(tmp, target)
            if image_id or memory_size:
                meta = {
                    'image_id': image_id if re.fullmatch(r'[a-fA-F0-9]{1,64}', image_id) else '',
                    'memory_size': int(memory_size) if re.fullmatch(r'[0-9]{1,10}', memory_size) else 0,
                }
                meta_target = target + '.meta.json'
                meta_tmp = meta_target + f'.tmp.{os.getpid()}'
                with open(meta_tmp, 'w') as meta_file:
                    json.dump(meta, meta_file, indent=2)
                    meta_file.write('\n')
                os.replace(meta_tmp, meta_target)
            return True
        except (OSError, ValueError):
            try:
                os.unlink(tmp)
            except FileNotFoundError:
                pass
            raise

    def copyfile(self, source, outputfile):
        while True:
            chunk = source.read(256 * 1024)
            if not chunk:
                break
            outputfile.write(chunk)

class RangeFile:
    def __init__(self, file, remaining):
        self.file = file
        self.remaining = remaining
    def read(self, size=-1):
        if self.remaining <= 0:
            return b''
        if size < 0 or size > self.remaining:
            size = self.remaining
        data = self.file.read(size)
        self.remaining -= len(data)
        if self.remaining <= 0:
            self.file.close()
        return data
    def close(self):
        self.file.close()

if __name__ == '__main__':
    os.chdir(ROOT)
    print(f'Glasspane listening on http://{BIND}:{PORT}/')
    ThreadingHTTPServer((BIND, PORT), Handler).serve_forever()
