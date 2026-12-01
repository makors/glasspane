#!/usr/bin/env python3
"""Commit sparse v86 disk writes into the raw disk and strip them from a saved state."""
import json
import os
import shutil
import struct
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATE = os.environ.get('STATE', os.path.join(ROOT, 'state', 'glasspane-state.bin'))
DISK = os.environ.get('DISK', os.path.join(ROOT, 'build', 'win10.raw'))
OUT_STATE = os.environ.get('OUT_STATE', STATE)
BLOCK_SIZE = 256
STATE_MAGIC = 0x86768676
STATE_VERSION = 6


def read_state_header(path):
    with open(path, 'rb') as f:
        header = f.read(16)
        if len(header) != 16:
            raise SystemExit('saved state is truncated')
        magic, version, total_length, info_length = struct.unpack('<IIII', header)
        if magic != STATE_MAGIC or version != STATE_VERSION or total_length != os.path.getsize(path):
            raise SystemExit('saved state is not a valid v86 format-6 state')
        info = json.loads(f.read(info_length))
        buffer_block_start = 16 + info_length
        buffer_block_start = buffer_block_start + 3 & ~3
    return info, buffer_block_start, total_length


def collect_buffer_ids(obj, result):
    if isinstance(obj, list):
        for value in obj:
            collect_buffer_ids(value, result)
    elif isinstance(obj, dict):
        if isinstance(obj.get('buffer_id'), int) and '__state_type__' in obj:
            result.add(obj['buffer_id'])
        for value in obj.values():
            if isinstance(value, (list, dict)):
                collect_buffer_ids(value, result)


def rewrite_buffer_ids(obj, id_map):
    if isinstance(obj, list):
        for value in obj:
            rewrite_buffer_ids(value, id_map)
    elif isinstance(obj, dict):
        if isinstance(obj.get('buffer_id'), int) and '__state_type__' in obj:
            obj['buffer_id'] = id_map[obj['buffer_id']]
        for value in obj.values():
            if isinstance(value, (list, dict)):
                rewrite_buffer_ids(value, id_map)


def backup_once(src, suffix):
    dst = src + suffix
    if os.path.exists(dst):
        return dst
    print(f'[glasspane] backing up {src} to {dst}')
    subprocess.run(['cp', '--reflink=auto', '--sparse=always', src, dst], check=True)
    return dst


def main():
    if not os.path.exists(STATE):
        raise SystemExit(f'missing {STATE}')
    if not os.path.exists(DISK):
        raise SystemExit(f'missing {DISK}')

    info, buffer_block_start, total_length = read_state_header(STATE)
    try:
        entries = info['state'][85][0][0][28][0]
    except (TypeError, IndexError, KeyError):
        raise SystemExit('could not locate the primary IDE disk write cache in this saved state')
    if not isinstance(entries, list):
        raise SystemExit('primary IDE disk write cache has an unexpected format')

    disk_size = os.path.getsize(DISK)
    write_ids = set()
    for entry in entries:
        if not (isinstance(entry, list) and len(entry) == 2 and isinstance(entry[1], dict)):
            raise SystemExit('disk write cache entry has an unexpected format')
        block_index, ref = entry
        buffer_id = ref.get('buffer_id')
        if ref.get('__state_type__') != 'Uint8Array' or not isinstance(buffer_id, int):
            raise SystemExit('disk write cache entry does not reference a Uint8Array')
        if block_index < 0 or (block_index + 1) * BLOCK_SIZE > disk_size:
            raise SystemExit(f'disk write block {block_index} is outside the raw disk')
        write_ids.add(buffer_id)

    print(f'[glasspane] committing {len(entries)} sparse write blocks ({len(entries) * BLOCK_SIZE / 1024**2:.1f} MiB)')

    if entries:
        backup_once(DISK, '.before-state-writeback')
        backup_once(STATE, '.before-state-writeback')

        with open(STATE, 'rb') as state_file, open(DISK, 'r+b') as disk_file:
            for entry in entries:
                block_index, ref = entry
                buffer_info = info['buffer_infos'][ref['buffer_id']]
                if buffer_info['length'] != BLOCK_SIZE:
                    raise SystemExit('disk write cache buffer is not 256 bytes')
                state_file.seek(buffer_block_start + buffer_info['offset'])
                data = state_file.read(BLOCK_SIZE)
                if len(data) != BLOCK_SIZE:
                    raise SystemExit('saved state ended inside a disk write buffer')
                disk_file.seek(block_index * BLOCK_SIZE)
                disk_file.write(data)
            disk_file.flush()
            os.fsync(disk_file.fileno())

    info['state'][85][0][0][28][0] = []

    referenced = set()
    collect_buffer_ids(info['state'], referenced)
    still_referenced = write_ids & referenced
    if still_referenced:
        raise SystemExit(f'{len(still_referenced)} disk write buffers are referenced elsewhere; refusing to strip them')

    old_infos = info['buffer_infos']
    referenced_ordered = sorted(referenced)
    id_map = {old_id: new_id for new_id, old_id in enumerate(referenced_ordered)}
    rewrite_buffer_ids(info['state'], id_map)

    new_infos = []
    output_offset = 0
    for old_id in referenced_ordered:
        old = old_infos[old_id]
        new_infos.append({'offset': output_offset, 'length': old['length']})
        output_offset += old['length']
        output_offset = output_offset + 3 & ~3
    info['buffer_infos'] = new_infos

    info_block = json.dumps(info, separators=(',', ':')).encode()
    new_buffer_block_start = 16 + len(info_block)
    new_buffer_block_start = new_buffer_block_start + 3 & ~3
    new_total_length = new_buffer_block_start + output_offset

    tmp_out = OUT_STATE + '.tmp'
    with open(STATE, 'rb') as state_file, open(tmp_out, 'wb') as out_file:
        out_file.write(struct.pack('<IIII', STATE_MAGIC, STATE_VERSION, new_total_length, len(info_block)))
        out_file.write(info_block)
        out_file.write(bytes(new_buffer_block_start - 16 - len(info_block)))
        for old_id, new_info in zip(referenced_ordered, new_infos):
            old = old_infos[old_id]
            state_file.seek(buffer_block_start + old['offset'])
            remaining = old['length']
            while remaining:
                data = state_file.read(min(1024 * 1024, remaining))
                if not data:
                    raise SystemExit('saved state ended inside a buffer')
                out_file.write(data)
                remaining -= len(data)
            padding = (-old['length']) % 4
            if padding:
                out_file.write(bytes(padding))

    actual_size = os.path.getsize(tmp_out)
    if actual_size != new_total_length:
        os.unlink(tmp_out)
        raise SystemExit(f'rewritten state size mismatch: {actual_size} != {new_total_length}')
    os.replace(tmp_out, OUT_STATE)

    print(f'[glasspane] stripped state: {total_length / 1024**2:.1f} MiB -> {new_total_length / 1024**2:.1f} MiB')
    print('[glasspane] raw disk now contains the committed writes; repackage chunks before installing the stripped state')


if __name__ == '__main__':
    main()
