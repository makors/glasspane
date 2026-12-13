const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { V86 } = require('../assets/v86/libv86.js');

const asset = file => path.join(__dirname, '../assets/v86', file);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glasspane-'));
const chunk = 64 * 1024;
const diskSize = 32 * chunk;
const source = Buffer.alloc(diskSize);
for(let i = 0; i < diskSize; i += chunk) {
  source.fill(i / chunk + 1, i, i + chunk);
  fs.writeFileSync(path.join(dir, `part-${i}-${i + chunk}.img`), source.subarray(i, i + chunk));
}
const vm = new V86({
  wasm_path: asset('v86.wasm'),
  bios: { url: asset('seabios.bin') },
  vga_bios: { url: asset('vgabios.bin') },
  memory_size: 8 * 1024 * 1024,
  hda: {
    url: path.join(dir, 'part.img'), size: diskSize, async: true,
    use_parts: true, fixed_chunk_size: chunk, cache_size: 16 * chunk,
  },
  autostart: false,
  disable_speaker: true,
  net_device: { type: 'none' },
});

vm.add_listener('emulator-ready', async () => {
  try {
    const disk = vm.v86.cpu.devices.ide.primary.master.buffer;
    const expected = Buffer.from(source);
    const read = (start, len) => new Promise(resolve => disk.get(start, len, resolve));
    const check = async (start, len) => {
      const actual = await read(start, len);
      assert(expected.subarray(start, start + len).equals(actual), 'mismatch at ' + start);
    };
    const write = (start, len, value) => {
      expected.fill(value, start, start + len);
      disk.set(start, new Uint8Array(len).fill(value), () => {});
    };
    // Cold reads should not retain a whole chunk just to return one sector.
    assert.equal((await read(512, 512)).buffer.byteLength, 512);
    await check(512, chunk - 1024);
    await check(chunk - 512, chunk + 1024);
    write(chunk - 512, 1536, 198);
    await check(0, 3 * chunk);
    const saved = await vm.save_state();
    const previous = Buffer.from(expected);
    write(chunk - 256, 256, 55);
    // A write that exists only in the later state must disappear even
    // if the chunk was evicted and reloaded with that write applied.
    write(2 * chunk + 1024, 512, 46);
    await check(0, 3 * chunk);
    for(let i = 3; i < 25; i++) await check(i * chunk, 512);
    assert(!disk.chunk_cache.has(0));
    // The sparse overlay can satisfy this read without a disk fetch.
    await check(chunk - 512, 1536);
    assert(!disk.chunk_cache.has(0));
    await check(0, 3 * chunk);
    await vm.restore_state(saved);
    previous.copy(expected);
    await check(0, 3 * chunk);
    console.log('Sparse disk writes, cache eviction and restore passed');
  } finally {
    await vm.destroy();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
