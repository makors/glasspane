// Run an actual BIOS and a tiny looping boot sector. No Windows files required.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { zstdCompressSync } = require('node:zlib');
const { V86 } = require('../assets/v86/libv86.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glasspane-profile-'));
const asset = (name) => path.join(__dirname, '../assets/v86', name);
const disk = Buffer.alloc(1 << 20);
disk.set([0x40, 0xeb, 0xfd]); // inc ax / jmp short -3
disk.set([0x55, 0xaa], 510);
fs.mkdirSync(path.join(dir, 'images'));
const image = {
  image_id: 'test',
  size: disk.length,
  memory_size: 16 << 20,
  url: 'images/disk.zst',
  state_url: 'images/state.zst',
  fixed_chunk_size: disk.length,
};
fs.writeFileSync(path.join(dir, 'images/manifest.json'), JSON.stringify(image));
fs.writeFileSync(path.join(dir, 'images/disk-0-1048576.zst'), zstdCompressSync(disk));
V86.prototype.zstd_decompress_worker = async () => disk;
const vm = new V86({
  wasm_path: asset('v86.wasm'),
  bios: { url: asset('seabios.bin') },
  vga_bios: { url: asset('vgabios.bin') },
  acpi: true,
  autostart: false,
  disable_speaker: true,
  net_device: { type: 'none' },
  memory_size: image.memory_size,
  vga_memory_size: 8 << 20,
  hda: {
    url: path.join(dir, image.url),
    size: disk.length,
    async: true,
    use_parts: true,
    fixed_chunk_size: disk.length,
  },
});
function run(...more) {
  const out = execFileSync(
    process.execPath,
    [
      path.join(__dirname, 'profile-runtime.cjs'),
      '--root',
      dir,
      '--scenario',
      'idle',
      '--millions',
      '8',
      '--cache',
      path.join(dir, 'cache'),
      ...more,
    ],
    { encoding: 'utf8', timeout: 30000 },
  );
  return JSON.parse(out.trim().split('\n').pop());
}
const timeout = setTimeout(() => {
  throw Error('VM did not initialize');
}, 15000);
vm.add_listener('emulator-ready', async () => {
  clearTimeout(timeout);
  try {
    fs.writeFileSync(
      path.join(dir, image.state_url),
      zstdCompressSync(new Uint8Array(await vm.save_state())),
    );
    const cold = run('--profile', path.join(dir, 'sample.cpuprofile'));
    const warm = run();
    assert(cold.modules > 0);
    assert(Object.values(cold.samples).some((n) => n > 0));
    assert.equal(cold.cache.hits, 0);
    assert.equal(warm.cache.hits, cold.modules);
    assert.equal(cold.traceSha256, warm.traceSha256);
    assert.equal(cold.ramSha256, warm.ramSha256);
    assert.equal(cold.instructions, warm.instructions);
    assert.deepEqual(cold.busiestSpaceSlices, warm.busiestSpaceSlices);
    assert(cold.addressSpaces >= 1);
    const compact = run('--compact-loops');
    assert(compact.compactLoops);
    assert(compact.modules > 0);
    const cache = path.join(dir, 'cache');
    const folder = path.join(cache, fs.readdirSync(cache)[0]);
    fs.writeFileSync(path.join(folder, fs.readdirSync(folder)[0]), 'corrupt');
    const fallback = run();
    assert.equal(fallback.cache.rejected, 1);
    assert.equal(fallback.ramSha256, cold.ramSha256);
    console.log('Deterministic replay, persistent module reuse and cache rejection passed');
  } finally {
    await vm.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
