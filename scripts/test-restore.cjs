// Check sparse RAM expansion with synthetic snapshots, without a Windows image.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { V86 } = require('../assets/v86/libv86.js');

const asset = file => path.join(__dirname, '../assets/v86', file);
const pageSize = 4096;
const size = 8 * 1024 * 1024;
const vm = new V86({
  wasm_path: asset('v86.wasm'),
  bios: { url: asset('seabios.bin') },
  vga_bios: { url: asset('vgabios.bin') },
  memory_size: size,
  hda: { buffer: new ArrayBuffer(1024 * 1024) },
  acpi: true,
  autostart: false,
  disable_speaker: true,
  net_device: { type: 'none' },
});

const timeout = setTimeout(() => { throw new Error('v86 initialization timed out'); }, 15000);
vm.add_listener('emulator-ready', async () => {
  clearTimeout(timeout);
  try {
    const cpu = vm.v86.cpu;
    // A graphical restore can allocate a new framebuffer while set_state
    // runs. Force the same view invalidation even on this headless machine.
    const vga = cpu.devices.vga;
    const restoreVga = vga.set_state.bind(vga);
    vga.set_state = state => {
      cpu.wasm_memory.grow(1);
      restoreVga(state);
    };
    const cases = {
      empty: () => false,
      small: i => i === 7,
      boundary: i => i < 256,
      overlap: i => i >= 1 && i <= 257,
      alternating: i => i % 2 === 0,
      gaps: i => i % 53 > 3 && i < size / pageSize - 7,
      dense: () => true,
    };
    for(const [name, present] of Object.entries(cases)) {
      const expected = Buffer.alloc(size);
      for(let i = 0; i < size / pageSize; i++) {
        if(!present(i)) continue;
        expected.fill(i % 251 + 1, i * pageSize, (i + 1) * pageSize);
        expected.writeUInt32LE(i, i * pageSize);
      }
      // Exercise multiple input windows, including a refill partway
      // through a guest RAM page. Repeating patterns compress too well.
      if(name === 'dense') require('node:crypto').randomFillSync(expected);
      cpu.mem8.set(expected);
      const raw = await vm.save_state();
      // Compare the format-6 buffers against the standalone CPU state.
      // A round trip alone could hide a simultaneous change in both paths.
      const data = Buffer.from(raw);
      const end = 16 + data.readUInt32LE(12);
      const { state, buffer_infos } = JSON.parse(data.toString('utf8', 16, end));
      const standalone = cpu.get_state();
      for(const slot of [77, 78]) {
        const { offset, length } = buffer_infos[state[slot].buffer_id];
        const start = ((end + 3) & ~3) + offset;
        assert(data.subarray(start, start + length).equals(standalone[slot]),
          name + ' serialized RAM or bitmap mismatch');
      }
      const zst = execFileSync('zstd', ['-q', '-1', '-c'], {
        input: new Uint8Array(raw),
        maxBuffer: 32 * 1024 * 1024,
      });
      if(name === 'dense' || name === 'gaps') await streamed(zst, expected);
      if(name === 'dense') {
        await streamed(zst.subarray(0, -1), expected, 'Truncated zstd state');
        await streamed(Buffer.concat([zst, Buffer.of(0)]), expected, 'Trailing zstd data');
        assert(zst.length > 4 * 1024 * 1024);
        for(const end of [2 * 1024 * 1024, zst.length - 1]) {
          const truncated = Uint8Array.from(zst.subarray(0, end)).buffer;
          await assert.rejects(() => vm.restore_state(truncated), /Truncated zstd state/);
        }
      }
      for(const state of [raw, Uint8Array.from(zst).buffer]) {
        cpu.mem8.fill(0xa5);
        await vm.restore_state(state);
        assert(expected.equals(cpu.mem8.subarray(0)), name + ' RAM mismatch');
      }
    }
    console.log('Raw, compressed and streamed RAM restore passed');
  } finally {
    await vm.destroy();
  }
});

// Deliver awkward boundaries, including splits in the magic and checksum.
// Check the startup event, since input must stay disabled until the last byte.
async function streamed(bytes, expected, failure = false) {
  let offset = 0, eof = false, ready = false;
  const machine = new V86({
    wasm_path: asset('v86.wasm'),
    bios: { url: asset('seabios.bin') },
    vga_bios: { url: asset('vgabios.bin') },
    memory_size: size,
    hda: { buffer: new ArrayBuffer(1024 * 1024) },
    acpi: true,
    autostart: false,
    disable_speaker: true,
    net_device: { type: 'none' },
    initial_state_stream: async () => {
      assert(!ready, 'ready fired during snapshot download');
      if(offset === bytes.length) {
        eof = true;
        return null;
      }
      const length = offset < 4 || bytes.length - offset <= 4 ? 1 :
        Math.min(65537, bytes.length - offset - 4);
      const chunk = bytes.subarray(offset, offset + length);
      offset += chunk.length;
      return chunk;
    },
  });
  let timer;
  try {
    const event = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error('stream timed out')), 10000);
      machine.add_listener('emulator-ready', () => {
        ready = true;
        resolve('ready');
      });
      machine.add_listener('download-error', e => resolve(e.message));
    });
    assert.equal(event, failure || 'ready');
    if(!failure) {
      assert(eof);
      assert(expected.equals(machine.v86.cpu.mem8.subarray(0)), 'streamed RAM mismatch');
    }
    assert(!machine.is_running());
  } finally {
    clearTimeout(timer);
    await machine.destroy();
  }
}
