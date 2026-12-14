# glasspane

Windows 10 running entirely in a browser tab. The x86 CPU, PC hardware, graphics, disk, keyboard, and mouse are emulated client-side by [v86](https://github.com/copy/v86); no VM is streamed from a server.

## Run

```sh
python3 serve.py 8000
```

Open <http://127.0.0.1:8000/>.

The generated Windows disk image is intentionally not committed. It is loaded lazily in compressed chunks over ordinary static HTTP. Do not deploy the repository root: it can contain the Microsoft ISO, raw disks, memory states, and other private build artifacts. If experimenting with private hosting, copy only `index.html`, `assets/`, and `images/` to a separate deployment directory. Generated Windows images generally may not be publicly redistributed without appropriate Microsoft rights.

## Build the Windows image locally

Requirements: Linux with KVM, Nix (with flakes/nix-command), zstd, curl, 7z, and about 20 GB of free disk space. QEMU and xorriso are supplied through Nix by the scripts.

```sh
scripts/build-image.sh
```

This expects the official 32-bit Windows 10 22H2 consumer ISO (`Win10_22H2_English_x32v1.iso`) and performs an unattended BIOS/IDE install of Windows 10 Pro in headless QEMU. Microsoft’s generated ISO URLs expire after 24 hours, so `scripts/download-iso.sh` explains how to supply the current signed URL and verifies the fixed Microsoft-published SHA256. After QEMU powers off automatically, package the raw disk:

```sh
scripts/package-image.sh
python3 serve.py 8000
```

For a fast startup, open the page with `?dev=1` and let Windows reach the desktop. Move the mouse over the display to initialize absolute input. Open Start once, wait for the icons to load, then close it and let disk activity settle. Use **Save state** and run `scripts/install-state.sh`. The saved v86 state is compressed and referenced as `initial_state`, causing later visits to restore directly to the desktop instead of booting from scratch. By default new browser boots use 1024 MiB RAM, the minimum for 32-bit Windows 10.

The VM resumes as soon as the snapshot is captured. You can keep using it
while the browser sends the snapshot to the local server in 16 MiB parts.
Wait for the saved confirmation before closing the tab or installing the state.
The server keeps one upload in progress. Starting another save supersedes an unfinished
upload, and only a completed upload replaces the previous snapshot. Restart
`serve.py` after upgrading from the single-request uploader. To check this
protocol with a temporary directory, run `python3 scripts/test-upload.py`.

Saved states also contain sparse disk writes made after packaging. `scripts/commit-state-writes.py` can commit those writes into the raw disk and strip them from the state; repackage and reinstall the state afterward. This substantially reduces restore memory pressure and avoids storing hundreds of thousands of tiny disk blocks in the state.

Useful development modes:

- `?iso=1` boots the installer ISO directly as a compatibility test.
- `?ram=768` changes guest RAM in MiB when no saved-state memory size is recorded; `?nostate=1` or `?fresh=1` boots without the saved state as a recovery escape hatch.
- `?stream=0` downloads the entire snapshot before decoding it. Use this to compare with the default streaming restore.
- `?dev=1` exposes the save-state control.
- `?jitpages=3` restores v86's original limit of three guest code pages per compiled module. Glasspane defaults to one page to reduce compilation work while opening apps. Workloads that jump frequently between pages may benefit from a larger limit. Valid values are 1, 2 and 3.
- `?efficiency=1` reduces background compilation by favoring code pages that run frequently in a short period. It can save CPU time at the cost of slower execution in some workloads.
- `?compact=1` limits duplication of loop bodies during JIT compilation. This experimental mode can reduce compiler CPU use. Its effect on application latency varies.
- `?autostart=1` starts the VM immediately without waiting for the Start button.

## Open directly into an app

Open `?dev=1`, launch the app inside Windows, and leave it focused. Choose
**Save state** and wait for the upload to finish. To keep the installed
desktop as the default and add a second starting point, run

```sh
scripts/install-state.sh --checkpoint notepad
```

Open `?autostart=1&checkpoint=notepad` to resume that session. Each new tab
starts from the same saved state. Changes stay in that tab unless saved
again. The upload slot is shared by all saves, so copy the raw file and
its adjacent `.meta.json` first if you need to keep a previous upload.
Use `--source path/to/copy.bin` to install a raw copy with matching metadata.

A checkpoint includes a full memory snapshot and pending disk writes.
It shares the packaged disk chunks with the default desktop. Keep these
files private. Repackaging the disk resets the checkpoint list, so capture
new checkpoints for the new disk and remove obsolete
`images/win10/checkpoint-*.bin.zst` files when no longer needed.
`?fresh=1` and `?nostate=1` bypass all snapshots. Run
`python3 scripts/test-checkpoint.py` to check installation without Windows.

## Notes

- Windows 10 is 32-bit because v86 emulates a 32-bit x86 CPU.
- The installer media is ordinary Windows 10 Pro consumer media rather than evaluation media. The ISO does not include a license or activation entitlement; use it only with a valid Windows license. Neither activation nor redistribution rights for a preinstalled Windows image are granted by the installation media.
- Windows 10 22H2 is end of support. Treat networking as untrusted and prefer leaving network emulation disabled. The generated image currently uses unattended local autologon with a well-known password, which is another reason not to enable networking or expose it beyond local experimentation.
- Browser emulation is single-threaded and much slower than KVM. Responsiveness comes primarily from a small installation, lazy compressed disk loading, and restoring a saved state.
- Bundled v86 build: copy/v86 commit `9457e7a2`, which includes NX-bit support required by Windows 10. Rebuild both assets together with `scripts/build-v86.sh`. This requires Node.js, make, Python 3, zstd, Nix, and Rust via rustup with the `wasm32-unknown-unknown` target installed. The patch in `patches/v86-performance.patch` sets the JavaScript and Rust JIT tables to 3,072 entries to reduce full cache clears during Windows startup. This can increase browser memory use.

## Check saved states and input

The browser decodes zstd snapshots as they arrive. When the response supports
a bring-your-own-buffer reader, Glasspane reuses a 1 MiB download buffer.
Other browsers use ordinary stream chunks or fall back to a full download.
The VM starts only after the decoder validates the frame and reaches the
end of the response.

v86 reads compressed snapshots through a 1 MiB input window in WebAssembly
and decompresses large packed memory buffers directly into guest RAM.
v86 expands the pages backwards to avoid a second RAM-sized buffer. When
saving, v86 writes runs of nonzero pages directly to the snapshot buffer. Run
`node scripts/test-restore.cjs` with `zstd` on PATH to check raw and compressed
states, split headers and checksums, overlapping copies, zero pages,
truncated and trailing input, and WebAssembly memory growth.

Compare a local Windows snapshot in fresh Node.js 24 or newer processes.

```sh
node scripts/benchmark-state.cjs --stream
node scripts/benchmark-state.cjs
```

Both runs report file read and restore time together (`loadMs`), peak
process RSS and the SHA-256 hash of guest RAM. Verify the hashes match.
The buffered run also reports decode and restore time alone (`restoreMs`).
Append `--save` to time an in-memory save. Neither run starts Windows or
changes the installed snapshot.
The measurements exclude browser rendering, network transfer, and upload.

Run `node scripts/test-disk.cjs` to check partial reads, writes spanning
chunks, eviction, and restoring an older snapshot with a warm disk cache.

Run `node scripts/test-input.cjs` after updating v86. This exercises the bundled
emulator's PS/2 command, status and data ports before and after restoring a
snapshot. It uses a blank in-memory disk and needs no Windows image. Each
port has one device binding shared by all access widths. Registering a second
device for 32-bit access to 0x60 or 0x64 can break the 8-bit keyboard and mouse
handlers. The Windows VMware mouse driver uses the existing 0x5658 interface.

For an end-to-end check, restore the desktop, move over the display, click the
Recycle Bin once and press Down. The selection should move to the next icon.
Use Win+R to check text entry once the shell has finished loading.

## When v86 compiles code

By default a physical code page qualifies for compilation after 200,000
interpreted instructions. Both profilers accept `--efficiency` to test the
same optional policy as `?efficiency=1` in the browser.

In efficiency mode, a page qualifies for compilation when its recent count reaches 100,000 or its
total reaches 1,000,000. The recent count decreases by one for every 32
guest instructions across all pages. This favors loops that are busy now
and avoids compiling many pages that Windows visits briefly during startup.
The counters reset on compilation and are discarded on page invalidation.
They use guest instruction counts, so host speed does not set the thresholds.

## Profile runtime performance

Run the offline profiler in a fresh Node.js 24 process for each trial. It reads
the installed image without modifying the disk or running the browser.
Use a private directory under `build/` for profiles, traces and cached code.
Generated modules can contain material from guest memory.

```sh
mkdir -p build/profile
node scripts/profile-runtime.cjs --scenario idle --millions 220 --profile build/profile/idle.cpuprofile
node scripts/profile-runtime.cjs --scenario start --millions 220 --profile build/profile/start.cpuprofile
node scripts/test-profile.cjs
```

The harness restores the same snapshot, drives v86 at a virtual 50 million
instructions per second, fixes the clock and random seed, waits for pending
disk reads and completes JIT compilation between CPU slices. The Start trial
injects Ctrl+Escape. It stops at the first slice boundary after the instruction
budget or 30 seconds of accumulated guest idle time. Use `--root DIR` to select
another image tree. The bundled emulator stays the same. Both profilers
accept `--jit-pages 1`, `2` or `3` with the same default as Glasspane.
The profile test boots a small 32-bit program that branches across a page
boundary and checks that the one-page and three-page settings produce
the same final guest RAM. Use `--compact-loops` to also limit duplication
of loop bodies with multiple entry points.

Check the instruction count, RAM hash and trace hash across repeats of
the same configuration. Changing JIT settings can change where a CPU slice
ends and when Windows receives interrupts, so hashes can differ between
configurations. Host timings and sample counts still vary. `cpuMs` includes other
threads in the Node process, including background compilation, so it can
exceed `wallMs`. `--profile` produces a V8
CPU profile plus approximate self-sample counts based on function names.
Inlined work can appear under dispatch or other. The idle trial measures
Windows background work in aggregate. The harness also counts CPU slices ending in user mode or a halt and
groups slices by guest address space. These samples cannot identify
individual Windows processes or measure exact per-process CPU time.
`--trace FILE` records physical page addresses, flags, module sizes and hashes.

For the experimental persistent cache, repeat the same command twice with
`--cache build/profile/modules`. Each snapshot and WASM build gets a separate
folder with up to 32 MiB of generated modules. The second run precompiles
those modules, then checks their bytes against newly generated v86 output
before instantiating them. v86 still analyzes and translates guest code.
Include `prepareMs` alongside `wallMs` when judging cache performance.
The browser does not load this cache.

### Measure a real desktop

Start `serve.py` in a separate terminal. The optional browser harness uses a
local Chromium executable and Playwright Core. Keep its dependencies in the
ignored build directory.

```sh
npm install --prefix build/browser-tools --no-save playwright-core@1.66.0
export NODE_PATH="$PWD/build/browser-tools/node_modules"
node scripts/profile-browser.cjs --chromium "$(command -v chromium)" --mode start
node scripts/profile-browser.cjs --chromium "$(command -v chromium)" --mode compare
node scripts/profile-browser.cjs --chromium "$(command -v chromium)" --mode quiet --seconds 120
```

Use `--url http://127.0.0.1:PORT/` for a different local server. Compare
`bootMs` with and without `--buffered` to measure snapshot streaming.
Start measures time until the default 1024×768 Windows 10 desktop
displays a dark Start panel
with rendered text. Compare repeats this in two fresh contexts and counts
exact matches among the first modules observed before Start appears. It uses
the shorter sample length for both runs, up to 240 modules. Hashing adds overhead,
so use Start for latency measurements. Start reports the module count and
total generated WebAssembly bytes from just before the keypress until the
panel appears. `rendererCpuMs` sums Chromium renderer CPU time across
threads, including background compilation, and can exceed `startMs`. It is
null if the renderer process list changes during measurement.
Use `--jit-pages 3` for the original page limit.
Pass `--compact-loops` to run the browser with `?compact=1` and compare against the default.

Quiet reports sampled CPU halt time and disk activity every 15 seconds.
Four consecutive windows need at least 100 samples each, at least 55% halted,
no pending reads, at most five reads and at most ten writes per window.
For a **staging server only**, add `--capture` to save a nonblank candidate
through that server's normal upload endpoint. This replaces its previous
raw save. It leaves the installed compressed image untouched. A timeout
without a qualifying window exits with code 2 when capturing. Verify the
desktop and benchmark the candidate before installing it on the main server.
