#!/usr/bin/env python3
"""Compress a saved v86 state and reference it from images/manifest.json."""
import argparse
import json
import os
import re
import shutil
import struct
import subprocess

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATE_RAW = os.path.join(ROOT, 'state', 'glasspane-state.bin')
OUTDIR = os.path.join(ROOT, 'images', 'win10')
MANIFEST = os.path.join(ROOT, 'images', 'manifest.json')


def state_memory_size(path):
    with open(path, 'rb') as f:
        header = f.read(16)
        if len(header) != 16:
            raise SystemExit('saved state is truncated')
        magic, version, total_length, info_length = struct.unpack('<IIII', header)
        if magic != 0x86768676 or version != 6 or total_length != os.path.getsize(path):
            raise SystemExit('saved state is not a valid v86 format-6 state')
        info = json.loads(f.read(info_length))
    return int(info['state'][0])


def atomic_json(path, value):
    tmp = path + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(value, f, indent=2)
        f.write('\n')
    os.replace(tmp, path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--checkpoint', help='install an alternate snapshot, keeping the default')
    parser.add_argument('--source', default=STATE_RAW, help='raw state path with adjacent metadata')
    args = parser.parse_args()
    name = args.checkpoint
    if name is not None and not re.fullmatch('[a-z0-9][a-z0-9-]{0,47}', name):
        parser.error('use 1-48 lowercase letters, numbers or hyphens, starting with a letter or number')
    if not os.path.exists(MANIFEST):
        raise SystemExit('missing images/manifest.json; run scripts/package-image.sh first')
    os.makedirs(OUTDIR, exist_ok=True)

    raw = args.source
    has_raw = os.path.exists(raw)
    if not has_raw and (name or not os.path.exists(raw + '.zst')):
        raise SystemExit(f'missing {raw}; use Save state in the browser first')

    with open(MANIFEST) as f:
        manifest = json.load(f)
    source = raw if has_raw else raw + '.zst'
    snapshot = os.stat(source)
    memory_size = state_memory_size(raw) if has_raw else 0
    meta = {}
    if os.path.exists(raw + '.meta.json'):
        with open(raw + '.meta.json') as f:
            meta = json.load(f)
    image_id = manifest.get('image_id')
    if name and (not image_id or not meta.get('image_id')):
        raise SystemExit('named checkpoints require a disk image ID and matching snapshot metadata')
    if meta.get('image_id') and image_id and meta['image_id'] != image_id:
        raise SystemExit('saved state was captured from a different disk image')
    if name and meta.get('memory_size') and int(meta['memory_size']) != memory_size:
        raise SystemExit('snapshot memory size does not match metadata')
    memory_size = int(meta.get('memory_size') or memory_size)

    filename = f'checkpoint-{name}.bin.zst' if name else 'state.bin.zst'
    output = os.path.join(OUTDIR, filename)
    tmp_out = output + f'.{os.getpid()}.tmp'
    if not has_raw:
        shutil.copyfile(source, tmp_out)
    else:
        with open(raw, 'rb') as inp, open(tmp_out, 'wb') as out:
            subprocess.run(['zstd', '-q', '-f', '-19', '-T0', '-c'], stdin=inp, stdout=out, check=True)
    subprocess.run(['zstd', '-q', '-t', tmp_out], check=True)
    if not os.path.samestat(snapshot, os.stat(source)):
        os.unlink(tmp_out)
        raise SystemExit('saved state replaced during compression')
    with open(MANIFEST) as f:
        if json.load(f) != manifest:
            os.unlink(tmp_out)
            raise SystemExit('disk manifest changed while compressing snapshot')
    os.replace(tmp_out, output)

    target = manifest
    if name:
        target = {'image_id': image_id}
        manifest.setdefault('checkpoints', {})[name] = target
    target['state_url'] = 'images/win10/' + filename
    target['state_compressed_bytes'] = os.path.getsize(output)
    if memory_size:
        target['memory_size'] = memory_size
    atomic_json(MANIFEST, manifest)
    print(f'[glasspane] installed {output} ({os.path.getsize(output) / 1024**2:.1f} MiB compressed)')


if __name__ == '__main__':
    main()
