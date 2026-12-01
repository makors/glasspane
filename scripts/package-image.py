#!/usr/bin/env python3
"""Split a raw disk into zstd-compressed fixed-size chunks for v86."""
import concurrent.futures
import hashlib
import json
import os
import shutil
import subprocess
import time
import uuid

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
INFILE = os.environ.get('INFILE', os.path.join(ROOT, 'build', 'win10.raw'))
OUTDIR = os.environ.get('OUTDIR', os.path.join(ROOT, 'images', 'win10'))
MANIFEST = os.environ.get('MANIFEST', os.path.join(ROOT, 'images', 'manifest.json'))
CHUNK = int(os.environ.get('CHUNK_SIZE', str(1024 * 1024)))
HASHFILE = os.path.join(OUTDIR, 'chunk-hashes.txt')
LEVEL = os.environ.get('ZSTD_LEVEL', '19')
JOBS = int(os.environ.get('ZSTD_JOBS', str(max(2, min(8, os.cpu_count() or 2)))))

def compress_one(item, previous_hashes):
    index, data = item
    offset = index * CHUNK
    end = offset + CHUNK
    dst = os.path.join(OUTDIR, f'chunk-{offset}-{end}.zst')
    digest = hashlib.sha256(data).hexdigest()
    if index < len(previous_hashes) and previous_hashes[index] == digest and os.path.exists(dst):
        return index, digest, os.path.getsize(dst), True
    tmp = dst + '.tmp'
    with open(tmp, 'wb') as out:
        subprocess.run(['zstd', '-q', '-f', '-' + LEVEL, '-c'], input=data, stdout=out, check=True)
    os.replace(tmp, dst)
    return index, digest, os.path.getsize(dst), False

def chunks():
    count = 0
    with open(INFILE, 'rb', buffering=16 * 1024 * 1024) as f:
        while True:
            data = f.read(CHUNK)
            if not data:
                break
            if len(data) < CHUNK:
                data += bytes(CHUNK - len(data))
            yield count, data
            count += 1

def main():
    pidfile = os.path.join(ROOT, 'state', 'qemu.pid')
    if os.path.exists(pidfile):
        try:
            pid = int(open(pidfile).read().strip())
            os.kill(pid, 0)
        except (ValueError, ProcessLookupError, PermissionError):
            pass
        else:
            raise SystemExit('QEMU is still running; wait for the finalizer to power it off before packaging')

    if not os.path.exists(INFILE):
        raise SystemExit(f'missing {INFILE}; run scripts/install-windows.sh first')
    if not shutil.which('zstd'):
        raise SystemExit('zstd is required')

    size = os.path.getsize(INFILE)
    if size % 512:
        raise SystemExit('raw disk size is not a multiple of 512 bytes')
    if CHUNK <= 0 or CHUNK & (CHUNK - 1):
        raise SystemExit('CHUNK_SIZE must be a power of two')

    os.makedirs(OUTDIR, exist_ok=True)

    hash_header = f'v1 chunk={CHUNK} zstd={LEVEL}'
    previous_hashes = []
    if os.path.exists(HASHFILE):
        with open(HASHFILE) as f:
            lines = [line.strip() for line in f]
        if lines and lines[0] == hash_header:
            previous_hashes = lines[1:]

    expected = (size + CHUNK - 1) // CHUNK
    print(f'[glasspane] compressing {size / 1024**3:.2f} GiB into {expected} chunks using {JOBS} workers')
    started = time.time()
    source = iter(chunks())
    done = 0

    chunk_results = {}
    reused = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=JOBS) as pool:
        pending = set()
        exhausted = False
        while pending or not exhausted:
            while not exhausted and len(pending) < JOBS * 2:
                try:
                    pending.add(pool.submit(compress_one, next(source), previous_hashes))
                except StopIteration:
                    exhausted = True
            if not pending:
                break
            finished, pending = concurrent.futures.wait(pending, return_when=concurrent.futures.FIRST_COMPLETED)
            for future in finished:
                index, digest, compressed_size, was_reused = future.result()
                chunk_results[index] = (digest, compressed_size)
                reused += was_reused
                done += 1
                if done % 250 == 0 or done == expected:
                    print(f'[glasspane] {done}/{expected} chunks in {time.time() - started:.1f}s')

    if done != expected:
        raise SystemExit(f'packaged {done} chunks, expected {expected}')

    expected_names = {
        f'chunk-{index * CHUNK}-{(index + 1) * CHUNK}.zst'
        for index in range(expected)
    }
    for name in os.listdir(OUTDIR):
        if name.startswith('chunk-') and name.endswith('.zst') and name not in expected_names:
            os.unlink(os.path.join(OUTDIR, name))

    total_compressed = sum(chunk_results[index][1] for index in range(expected))
    tmp_hashfile = HASHFILE + '.tmp'
    with open(tmp_hashfile, 'w') as f:
        f.write(hash_header + '\n')
        for index in range(expected):
            f.write(chunk_results[index][0] + '\n')
    os.replace(tmp_hashfile, HASHFILE)
    manifest = {
        'name': 'Windows 10 Pro 22H2 (32-bit)',
        'url': 'images/win10/chunk.zst',
        'size': size,
        'fixed_chunk_size': CHUNK,
        'chunks': expected,
        'compressed_bytes': total_compressed,
        'image_id': uuid.uuid4().hex,
        'created': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
    }

    state_out = os.path.join(OUTDIR, 'state.bin.zst')
    if os.path.exists(state_out):
        os.unlink(state_out)

    os.makedirs(os.path.dirname(MANIFEST), exist_ok=True)
    with open(MANIFEST, 'w') as f:
        json.dump(manifest, f, indent=2)
        f.write('\n')

    print(f'[glasspane] wrote {expected} chunks ({reused} reused), {total_compressed / 1024**2:.1f} MiB compressed')
    print(f'[glasspane] manifest: {MANIFEST}')

if __name__ == '__main__':
    main()
