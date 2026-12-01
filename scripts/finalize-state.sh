#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

DISK=${DISK:-build/win10.raw}
STATE=${STATE:-state/glasspane-state.bin}
export DISK STATE
export INFILE=${INFILE:-$DISK}
export ZSTD_LEVEL=${ZSTD_LEVEL:-10}

python3 scripts/commit-state-writes.py
scripts/package-image.py
python3 - <<'PY'
import json
import os

manifest_path = 'images/manifest.json'
meta_path = os.environ.get('STATE', 'state/glasspane-state.bin') + '.meta.json'
with open(manifest_path) as f:
    manifest = json.load(f)
meta = {}
if os.path.exists(meta_path):
    with open(meta_path) as f:
        meta = json.load(f)
meta['image_id'] = manifest['image_id']
meta['writeback_committed'] = True
if os.environ.get('MEMORY_SIZE'):
    meta['memory_size'] = int(os.environ['MEMORY_SIZE'])
tmp = meta_path + '.tmp'
with open(tmp, 'w') as f:
    json.dump(meta, f, indent=2)
    f.write('\n')
os.replace(tmp, meta_path)
PY
scripts/install-state.sh
printf '[glasspane] finalized disk writes, chunks, and saved state\n'
