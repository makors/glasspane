// Fixed-work, offline v86 harness. Run each trial in a fresh Node process.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Session } = require('node:inspector/promises');
const { zstdDecompressSync } = require('node:zlib');
const { parseArgs } = require('node:util');
const { values: args } = parseArgs({
  options: {
    scenario: { type: 'string', default: 'start' },
    millions: { type: 'string', default: '120' },
    root: { type: 'string', default: path.resolve(__dirname, '..') },
    profile: { type: 'string' },
    trace: { type: 'string' },
    cache: { type: 'string' },
    efficiency: { type: 'boolean', default: false },
    'jit-pages': { type: 'string', default: '1' },
    'compact-loops': { type: 'boolean' },
  },
});
if (!['1', '2', '3'].includes(args['jit-pages'])) throw Error('Use --jit-pages 1, 2 or 3');
const jitPages = Number(args['jit-pages']);
const root = path.resolve(args.root);
const budget = Number(args.millions) * 1e6;
if (
  !['idle', 'start'].includes(args.scenario) ||
  !Number.isSafeInteger(budget) ||
  budget <= 0 ||
  budget > 4e9
) {
  throw Error('Use --scenario idle|start and --millions 1..4000');
}
const asset = (file) => path.join(__dirname, '..', 'assets/v86', file);
const image = JSON.parse(fs.readFileSync(path.join(root, 'images/manifest.json')));
if (!zstdDecompressSync) throw Error('Use Node.js 24 or newer');
if (!image.state_url || !image.memory_size) throw Error('Install a saved state first');
const digest = (data) => createHash('sha256').update(data).digest('hex');
const now = performance.now.bind(performance);
let cpu,
  counter = 0,
  instructions = 0,
  idleMs = 0;
function clock() {
  if (cpu) {
    const current = cpu.instruction_counter[0];
    instructions += (current - counter) >>> 0;
    counter = current;
  }
  return instructions / 50000 + idleMs;
}
// v86 binds performance.now at module load. Only the guest sees virtual time.
const { V86 } = (() => {
  const hostPerformance = global.performance;
  try {
    global.performance = { now: clock };
    return require(asset('libv86.js'));
  } finally {
    global.performance = hostPerformance;
  }
})();
const hostDate = Date.now;
Date.now = () => 1700000000000 + Math.floor(clock());
let seed = 42;
V86.prototype.zstd_decompress_worker = async (size, data) =>
  zstdDecompressSync(data, { maxOutputLength: size });
const machine = new V86({
  wasm_fn: async (imports) => {
    imports.env.get_rand_int = () => (seed = (Math.imul(seed, 1664525) + 1013904223) | 0);
    return (await WebAssembly.instantiate(fs.readFileSync(asset('v86.wasm')), imports)).instance
      .exports;
  },
  memory_size: image.memory_size,
  vga_memory_size: 8 << 20,
  acpi: true,
  bios: { url: asset('seabios.bin') },
  vga_bios: { url: asset('vgabios.bin') },
  disable_speaker: true,
  net_device: { type: 'none' },
  autostart: false,
  hda: {
    url: path.resolve(root, image.url),
    size: image.size,
    async: true,
    use_parts: true,
    fixed_chunk_size: image.fixed_chunk_size,
  },
});

machine.add_listener('emulator-ready', async () => {
  try {
    const state = fs.readFileSync(path.resolve(root, image.state_url));
    const input =
      state.byteLength === state.buffer.byteLength
        ? state.buffer
        : state.buffer.slice(state.byteOffset, state.byteOffset + state.length);
    await machine.restore_state(input);
    cpu = machine.v86.cpu;
    counter = cpu.instruction_counter[0];
    cpu.set_jit_config(1, jitPages);
    if (args.efficiency) cpu.set_jit_config(4, 1);
    // JIT setting 3 limits duplicated blocks in multi-entry loops.
    if (args['compact-loops']) cpu.set_jit_config(3, 0);
    const start = now();
    const cache =
      args.cache &&
      require('./jit-prototype.cjs').prepare(args.cache, state, fs.readFileSync(asset('v86.wasm')));
    await trial(cache, Math.round(now() - start));
  } finally {
    Date.now = hostDate;
    await machine.destroy();
  }
});

function summarize(profile) {
  const counts = {};
  for (const {
    callFrame: { functionName: name, url },
    hitCount: n,
  } of profile.nodes) {
    if (!n) continue;
    let group = 'other';
    if (url.startsWith('wasm://') && !url.includes('/v86.wasm')) group = 'translated';
    else if (/page_walk|translate_address|tlb/.test(name)) group = 'addressTranslation';
    else if (/jit|codegen|control_flow|wasmgen/.test(name)) group = 'jit';
    else if (/interpreter|instructions|instr_|modrm_resolve|read_imm/.test(name))
      group = 'interpreter';
    else if (/safe_read|safe_write|cpu6memory/.test(name)) group = 'memory';
    else if (/hardware_timers|port_read|port_write|ide_|mmap|screen_fill/.test(name))
      group = 'devices';
    else if (name === 'main_loop') group = 'dispatch';
    counts[group] = (counts[group] || 0) + n;
  }
  return counts;
}

async function trial(cache, prepareMs) {
  let pending,
    compileMs = 0,
    diskWaitMs = 0,
    reads = 0,
    writes = 0,
    slices = 0;
  const trace = [];
  const spaces = new Map();
  let userSlices = 0;
  let haltedSlices = 0;
  // Complete compilation after leaving Rust's JIT lock and before the next
  // CPU slice. The normal asynchronous browser path is unaffected.
  cpu.codegen_finalize = (slot, start, flags, ptr, len) => {
    if (pending) throw Error('Overlapping compilation');
    const bytes = new Uint8Array(cpu.wasm_memory.buffer, ptr >>> 0, len).slice();
    pending = () => {
      const key = digest(bytes);
      const t = now();
      const module = cache?.lookup(key, bytes) ?? new WebAssembly.Module(bytes);
      const instance = new WebAssembly.Instance(module, { e: cpu.jit_imports });
      cpu.wm.wasm_table.set(1024 + slot, instance.exports.f);
      cpu.codegen_finalize_finished(slot, start, flags);
      compileMs += now() - t;
      cache?.record(key, bytes);
      trace.push([start >>> 0, flags, len, key]);
    };
  };
  let inFlight = 0;
  machine.add_listener('ide-read-start', () => inFlight++);
  machine.add_listener('ide-read-end', () => {
    reads++;
    inFlight--;
  });
  machine.add_listener('ide-write-end', () => writes++);
  const profiler = new Session();
  if (args.profile) {
    profiler.connect();
    await profiler.post('Profiler.enable');
    await profiler.post('Profiler.start');
  }
  const keys = args.scenario === 'start' ? [29, 1, 129, 157] : [];
  const cpuStart = process.cpuUsage();
  const t0 = now();
  while (instructions < budget && idleMs < 30000) {
    if (keys.length && clock() >= (4 - keys.length) * 8)
      machine.bus.send('keyboard-code', keys.shift());
    const before = instructions;
    const delay = cpu.main_loop();
    slices++;
    // Sample at slice boundaries. CR3 identifies an address space, not a
    // process name. Never dump guest memory or the address itself.
    const space = cpu.cr[3];
    spaces.set(space, (spaces.get(space) || 0) + 1);
    if (cpu.cpl[0] === 3) userSlices++;
    if (cpu.in_hlt[0]) haltedSlices++;
    clock();
    if (delay > 0) idleMs += Math.min(delay, 10);
    else if (instructions === before) idleMs += 0.05;
    if (pending) {
      pending();
      pending = null;
    }
    if (inFlight) {
      const start = now();
      while (inFlight) {
        if (now() - start > 30000) throw Error('Disk read timed out');
        await new Promise((resolve) => setImmediate(resolve));
      }
      diskWaitMs += now() - start;
    }
  }
  const wallMs = Math.round(now() - t0);
  const usage = process.cpuUsage(cpuStart);
  let samples;
  if (args.profile) {
    const { profile } = await profiler.post('Profiler.stop');
    profiler.disconnect();
    samples = summarize(profile);
    fs.writeFileSync(args.profile, JSON.stringify(profile));
  }
  cache?.flush();
  if (args.trace) fs.writeFileSync(args.trace, JSON.stringify(trace));
  const report = {
    image: image.image_id,
    scenario: args.scenario,
    instructions,
    slices,
    userSlices,
    haltedSlices,
    addressSpaces: spaces.size,
    busiestSpaceSlices: [...spaces.values()].sort((a, b) => b - a).slice(0, 5),
    guestMs: Math.round(clock()),
    wallMs,
    cpuMs: Math.round((usage.user + usage.system) / 1000),
    jitPages,
    efficiency: !!cpu.wm.exports.get_jit_config(4),
    compactLoops: !!args['compact-loops'],
    prepareMs,
    cache: cache?.stats,
    samples,
    idleMs: Math.round(idleMs),
    compileMs: Math.round(compileMs),
    diskWaitMs: Math.round(diskWaitMs),
    reads,
    writes,
    modules: trace.length,
    uniquePages: new Set(trace.map((x) => x[0])).size,
    codeBytes: trace.reduce((s, x) => s + x[2], 0),
    traceSha256: digest(JSON.stringify(trace)),
    ramSha256: digest(cpu.mem8.subarray(0)),
  };
  console.log(JSON.stringify(report));
}
