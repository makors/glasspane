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
// Enter 32-bit protected mode and sum 1..800000 across two code pages.
// Only the correct result reaches HLT. A bad sum spins until the budget expires.
disk.set(Buffer.from([
  'fa31c08ed88ec0',             // cli; xor ax,ax; mov ds,ax; mov es,ax
  'be5d7cbf0080b91200f3a4',     // copy 18 bytes from 0x7c5d to 0x8000
  '0f0116407c0f20c00c010f22c0', // lgdt [0x7c40]; set CR0.PE
  'ea467c0800',                 // far jump to 8:0x7c46
  '00000000',                   // alignment
  '0000000000000000',           // null descriptor
  'ffff0000009acf00',           // flat 32-bit code
  'ffff00000092cf00',           // flat 32-bit data
  '1700287c0000',               // GDTR
  '66b810008ed88ec0',           // mov ax,16; mov ds,ax; mov es,ax
  '31c031d2b900350c00',         // zero eax and edx; mov ecx,800000
  '40e9a3030000',               // 0x7c57: inc eax; jmp 0x8000
  '01c2490f854efcffff',         // 0x8000: add edx,eax; dec ecx; jnz 0x7c57
  '81fa809a828175fef4',         // cmp edx,0x81829a80; jne $; hlt
].join(''), 'hex'));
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
      '16',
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
    const cache = path.join(dir, 'cache');
    const folder = path.join(cache, fs.readdirSync(cache)[0]);
    fs.writeFileSync(path.join(folder, fs.readdirSync(folder)[0]), 'corrupt');
    const fallback = run();
    assert.equal(fallback.cache.rejected, 1);
    assert.equal(fallback.ramSha256, cold.ramSha256);
    assert.equal(cold.jitPages, 1);
    assert(cold.haltedSlices > 0 && cold.instructions < 16e6);
    const original = run('--jit-pages', '3');
    assert.equal(original.jitPages, 3);
    assert.equal(original.instructions, cold.instructions);
    assert.equal(original.ramSha256, cold.ramSha256);
    assert.notEqual(original.traceSha256, cold.traceSha256);
    assert.equal(cold.efficiency, false);
    const efficient = run('--efficiency');
    assert.equal(efficient.efficiency, true);
    assert.equal(efficient.ramSha256, cold.ramSha256);
    assert.equal(efficient.instructions, cold.instructions);
    assert(efficient.modules > 0);
    const compact = run('--compact-loops');
    assert.equal(compact.instructions, cold.instructions);
    assert.equal(compact.ramSha256, cold.ramSha256);
    assert.equal(compact.jitPages, 1);
    assert(compact.compactLoops);
    assert(compact.modules > 0);
    console.log('Cross-page replay, persistent module reuse and cache rejection passed');
  } finally {
    await vm.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
