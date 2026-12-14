// Optional Chromium companion to profile-runtime.cjs. See README for setup.
const { chromium } = require('playwright-core');
const { parseArgs } = require('node:util');
const { values: args } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://127.0.0.1:8000/' },
    chromium: { type: 'string' },
    mode: { type: 'string', default: 'start' },
    seconds: { type: 'string', default: '120' },
    capture: { type: 'boolean' },
    buffered: { type: 'boolean' },
    efficiency: { type: 'boolean', default: false },
    'jit-pages': { type: 'string', default: '1' },
    'compact-loops': { type: 'boolean' },
  },
});
if (!['1', '2', '3'].includes(args['jit-pages'])) throw Error('Use --jit-pages 1, 2 or 3');
const jitPages = Number(args['jit-pages']);
const url = new URL(args.url);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.protocol !== 'http:')
  throw Error('Use a local Glasspane server');
const timeout = Number(args.seconds) * 1000;
if (!Number.isSafeInteger(timeout) || timeout < 1000) throw Error('Invalid timeout');
if (!['start', 'compare', 'quiet'].includes(args.mode) || (args.capture && args.mode !== 'quiet'))
  throw Error('Choose start, compare or quiet. Only quiet accepts --capture.');
url.search = '?autostart=1&jitpages=' + jitPages;
if (args.efficiency) url.searchParams.set('efficiency', '1');
if (args.buffered) url.searchParams.set('stream', '0');
if (args.capture) url.searchParams.set('dev', '1');
if (args['compact-loops']) url.searchParams.set('compact', '1');

async function open(browser) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', (e) => console.error(e.message));
  const start = Date.now();
  await page.goto(url.href, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.glasspaneMetrics?.().running, null, { timeout: 120000 });
  const { image, pages, efficiency } = await page.evaluate(() => ({
    image: bootConfig.manifest.image_id,
    pages: emulator.v86.cpu.wm.exports.get_jit_config(1),
    efficiency: !!emulator.v86.cpu.wm.exports.get_jit_config(4),
  }));
  if (efficiency !== args.efficiency) throw Error('Unexpected JIT efficiency setting');
  if (pages !== jitPages) throw Error(`Requested ${jitPages} JIT pages, got ${pages}`);
  const bootMs = Date.now() - start;
  return { page, image, bootMs };
}

// Include background Wasm compilation threads. Each trial has one page
// in a private Chromium instance. A renderer restart invalidates the delta.
async function rendererTimes(session) {
  const { processInfo } = await session.send('SystemInfo.getProcessInfo');
  return new Map(
    processInfo.filter(p => p.type === 'renderer').map(p => [p.id, p.cpuTime]),
  );
}

function rendererDelta(before, after) {
  if (!before.size || before.size !== after.size) return null;
  let seconds = 0;
  for (const [pid, time] of before) {
    if (!after.has(pid) || after.get(pid) < time) return null;
    seconds += after.get(pid) - time;
  }
  return Math.round(seconds * 1000);
}

async function startTrial(browser, trace) {
  const { page, image, bootMs } = await open(browser);
  const session = await browser.newBrowserCDPSession();
  try {
    await page.evaluate((trace) => {
      const cpu = emulator.v86.cpu;
      const compile = cpu.codegen_finalize.bind(cpu);
      window.compilations = [];
      window.jitStats = { modules: 0, codeBytes: 0 };
      cpu.codegen_finalize = (slot, addr, flags, ptr, len) => {
        jitStats.modules++;
        jitStats.codeBytes += len;
        if (trace && compilations.length < 240) {
          const bytes = new Uint8Array(cpu.wasm_memory.buffer, ptr >>> 0, len);
          compilations.push(
            crypto.subtle.digest('SHA-256', bytes).then((hash) => ({
              page: addr >>> 0,
              digest: Array.from(new Uint8Array(hash), (b) =>
                b.toString(16).padStart(2, '0'),
              ).join(''),
            })),
          );
        }
        return compile(slot, addr, flags, ptr, len);
      };
    }, trace);
    const before = await rendererTimes(session);
    const start = Date.now();
    await page.keyboard.press('Control+Escape', { delay: 80 });
    // Default 1024x768 English Windows 10 image. Require a dark Start panel
    // plus rendered menu text to filter out cursor movement and empty panels.
    await page.waitForFunction(
      () => {
        const canvas = document.querySelector('canvas');
        if (canvas.width !== 1024 || canvas.height !== 768)
          throw Error('Start detector requires 1024x768');
        const ctx = canvas.getContext('2d');
        if (ctx.getImageData(180, 530, 1, 1).data[2] >= 80) return false;
        const pixels = ctx.getImageData(60, 155, 230, 510).data;
        let light = 0;
        for (let i = 0; i < pixels.length; i += 4) if (pixels[i] > 170) light++;
        return light > 900;
      },
      null,
      { timeout, polling: 150 },
    );
    const startMs = Date.now() - start;
    const rendererCpuMs = rendererDelta(before, await rendererTimes(session));
    const metrics = await page.evaluate(() => ({ ...glasspaneMetrics(), ...jitStats }));
    console.log(
      JSON.stringify({
        image, bootMs, startMs, rendererCpuMs, jitPages, efficiency: args.efficiency,
        compactLoops: !!args['compact-loops'], metrics,
      }),
    );
    if (trace) {
      // With fewer compilations the target count may never be reached.
      // Stop at the same visible event used by the latency benchmark.
      const modules = await page.evaluate(n => Promise.all(compilations.slice(0, n)), metrics.modules);
      return { image, modules };
    }
  } finally {
    await session.detach();
    await page.close();
  }
}

async function quietTrial(browser) {
  const { page, image, bootMs } = await open(browser);
  console.log(JSON.stringify({ image, bootMs }));
  const start = Date.now();
  await page.evaluate(() => {
    window.activity = { samples: 0, halted: 0, reads: ideReadCount, writes: ideWriteCount };
    setInterval(() => {
      activity.samples++;
      if (emulator.v86.cpu.in_hlt[0]) activity.halted++;
    }, 100);
  });
  let streak = 0;
  while (Date.now() - start < timeout) {
    await page.waitForTimeout(Math.min(15000, Math.max(1, timeout - (Date.now() - start))));
    const stats = await page.evaluate(() => {
      const result = {
        samples: activity.samples,
        idle: activity.halted / Math.max(1, activity.samples),
        reads: ideReadCount - activity.reads,
        writes: ideWriteCount - activity.writes,
        pending: ideReadsInFlight,
        running: emulator.is_running(),
      };
      activity = { samples: 0, halted: 0, reads: ideReadCount, writes: ideWriteCount };
      return result;
    });
    console.log(JSON.stringify({ elapsedMs: Date.now() - start, ...stats }));
    if (!stats.running) throw Error('Guest stopped');
    streak =
      stats.samples >= 100 &&
      stats.idle >= 0.55 &&
      !stats.pending &&
      stats.reads <= 5 &&
      stats.writes <= 10
        ? streak + 1
        : 0;
    if (streak >= 4) {
      if (args.capture) {
        const visible = await page.evaluate(() => {
          const canvas = document.querySelector('canvas');
          const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
          for (let i = 0; i < data.length; i += 64)
            if (data[i] + data[i + 1] + data[i + 2] > 90) return true;
          return false;
        });
        if (!visible) throw Error('Refusing to capture a blank display');
        await page.evaluate(() => document.getElementById('savestate').click());
        await page.waitForFunction(() => !savingState, null, { timeout: 240000 });
        const status = await page.evaluate(() => statusEl.textContent);
        if (!status.startsWith('State saved to')) throw Error('Snapshot upload failed');
      }
      console.log(JSON.stringify({ quiet: true, captured: !!args.capture }));
      return;
    }
    // Keep the guest display awake between samples.
    await page.mouse.move(700 + (Math.floor((Date.now() - start) / 15000) % 9), 460);
  }
  console.log(JSON.stringify({ quiet: false, captured: false }));
  if (args.capture) process.exitCode = 2;
}

(async () => {
  const browser = await chromium.launch({
    executablePath: args.chromium,
    args: ['--disable-dev-shm-usage'],
  });
  try {
    if (args.mode === 'quiet') return await quietTrial(browser);
    if (args.mode === 'start') return await startTrial(browser, false);
    const a = await startTrial(browser, true),
      b = await startTrial(browser, true);
    if (a.image !== b.image) throw Error('Image changed between trials');
    const count = Math.min(a.modules.length, b.modules.length);
    if (!count) throw Error('No compiled modules to compare');
    const firstTrial = a.modules.slice(0, count);
    const secondTrial = b.modules.slice(0, count);
    const pages = new Set(firstTrial.map((x) => x.page)),
      hashes = new Set(firstTrial.map((x) => x.digest));
    const second = new Set(secondTrial.map((x) => x.page));
    console.log(
      JSON.stringify({
        compared: count,
        sharedPages: [...second].filter((page) => pages.has(page)).length,
        reusable: secondTrial.filter((x) => hashes.has(x.digest)).length,
      }),
    );
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
