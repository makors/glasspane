// Measure the real local snapshot without running the guest or writing files.
const { createHash } = require('node:crypto');
const { createReadStream, readFileSync } = require('node:fs');
const path = require('node:path');
const { zstdDecompressSync } = require('node:zlib');
const { V86 } = require('../assets/v86/libv86.js');

const root = path.resolve(__dirname, '..');
const asset = name => path.join(root, 'assets/v86', name);
const image = JSON.parse(readFileSync(path.join(root, 'images/manifest.json'), 'utf8'));
if(!image.state_url || !image.memory_size) throw new Error('Install a saved state first');
if(!zstdDecompressSync) throw new Error('Use Node.js 24 or newer');

// The browser uses a Worker to read disk chunks. Node needs just the MBR
// for IDE initialization. Snapshot decompression still uses the bundled WASM.
V86.prototype.zstd_decompress_worker = async (size, bytes) =>
  zstdDecompressSync(bytes, { maxOutputLength: size });

const streaming = process.argv.includes('--stream');
const statePath = path.resolve(root, image.state_url);
if(streaming && !statePath.endsWith('.zst')) throw Error('Streaming requires a zstd snapshot');
let loadStart, chunks;
async function nextChunk() {
  if(!chunks) {
    loadStart = performance.now();
    chunks = createReadStream(statePath, { highWaterMark: 256 * 1024 })[Symbol.asyncIterator]();
  }
  const { value, done } = await chunks.next();
  return done ? null : value;
}

const vm = new V86({
  initial_state_stream: streaming ? nextChunk : undefined,
  wasm_path: asset('v86.wasm'),
  bios: { url: asset('seabios.bin') },
  vga_bios: { url: asset('vgabios.bin') },
  memory_size: image.memory_size,
  vga_memory_size: 8 * 1024 * 1024,
  acpi: true,
  autostart: false,
  disable_speaker: true,
  net_device: { type: 'none' },
  hda: {
    url: path.resolve(root, image.url), size: image.size,
    fixed_chunk_size: image.fixed_chunk_size, async: true, use_parts: true,
  },
});

vm.add_listener('download-error', async e => {
  console.error(e.message || 'Snapshot download failed');
  process.exitCode = 1;
  await chunks?.return();
  await vm.destroy();
});

vm.add_listener('emulator-ready', async () => {
  try {
    let restoreMs;
    if(!streaming) {
      loadStart = performance.now();
      const bytes = readFileSync(statePath);
      const input = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const start = performance.now();
      await vm.restore_state(input);
      restoreMs = Math.round(performance.now() - start);
    }
    const loadMs = Math.round(performance.now() - loadStart);
    const peakMiB = Math.round(process.resourceUsage().maxRSS / 1024);
    const cpu = vm.v86.cpu;
    const ramSha256 = createHash('sha256').update(cpu.mem8.subarray(0)).digest('hex');
    console.log({ image: image.image_id, streaming, loadMs, ...(!streaming && { restoreMs }), peakMiB, ramSha256 });

    if(process.argv.includes('--save')) {
      const beforeSave = performance.now();
      const saved = await vm.save_state();
      console.log({
        saveMs: Math.round(performance.now() - beforeSave),
        savedBytes: saved.byteLength,
        cumulativePeakMiB: Math.round(process.resourceUsage().maxRSS / 1024),
      });
    }
  } finally {
    await vm.destroy();
  }
});
