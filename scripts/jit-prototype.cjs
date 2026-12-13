// Experimental local JIT bytecode cache for the offline profiler. Never
// import generated functions into a guest unless v86 emitted identical code.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const limit = 32 * 1024 * 1024;

function prepare(directory, state, runtime) {
  const cache = new Map();
  const stats = { bytes: 0, hits: 0, loaded: 0, rejected: 0 };
  const key = createHash('sha256').update(state).update(runtime).digest('hex');
  const folder = path.join(directory, key);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(folder).sort()) {
    if (!/^[0-9a-f]{64}$/.test(name)) continue;
    const file = path.join(folder, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > limit - stats.bytes) continue;
    const bytes = fs.readFileSync(file);
    if (hash(bytes) !== name || !WebAssembly.validate(bytes)) {
      stats.rejected++;
      continue;
    }
    cache.set(name, { bytes, module: new WebAssembly.Module(bytes) });
    stats.loaded++;
    stats.bytes += bytes.length;
  }
  return {
    stats,
    lookup(key, bytes) {
      const hit = cache.get(key);
      if (!hit?.module || !hit.bytes.equals(bytes)) return;
      stats.hits++;
      return hit.module;
    },
    record(key, bytes) {
      if (!cache.has(key) && stats.bytes + bytes.length <= limit) {
        cache.set(key, { bytes });
        stats.bytes += bytes.length;
      }
    },
    flush() {
      for (const [name, entry] of cache) {
        if (entry.module) continue;
        try {
          fs.writeFileSync(path.join(folder, name), entry.bytes, { flag: 'wx', mode: 0o600 });
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
      }
    },
  };
}
module.exports = { prepare };
