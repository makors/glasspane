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
- `?dev=1` exposes the save-state control.
- `?autostart=1` starts the VM immediately without waiting for the Start button.

## Notes

- Windows 10 is 32-bit because v86 emulates a 32-bit x86 CPU.
- The installer media is ordinary Windows 10 Pro consumer media rather than evaluation media. The ISO does not include a license or activation entitlement; use it only with a valid Windows license. Neither activation nor redistribution rights for a preinstalled Windows image are granted by the installation media.
- Windows 10 22H2 is end of support. Treat networking as untrusted and prefer leaving network emulation disabled. The generated image currently uses unattended local autologon with a well-known password, which is another reason not to enable networking or expose it beyond local experimentation.
- Browser emulation is single-threaded and much slower than KVM. Responsiveness comes primarily from a small installation, lazy compressed disk loading, and restoring a saved state.
- Bundled v86 build: copy/v86 commit `9457e7a2`, which includes NX-bit support required by Windows 10. Rebuild both assets together with `scripts/build-v86.sh`. This requires Node.js, make, Python 3, zstd, Nix, and Rust via rustup with the `wasm32-unknown-unknown` target installed. The patch in `patches/v86-performance.patch` sets the JavaScript and Rust JIT tables to 3,072 entries to reduce full cache clears during Windows startup. This can increase browser memory use.

## Check saved states and input

v86 reads compressed snapshots through a 1 MiB input window in WebAssembly
and decompresses large packed memory buffers directly into guest RAM.
v86 expands the pages backwards to avoid a second RAM-sized buffer. When
saving, v86 writes runs of nonzero pages directly to the snapshot buffer. Run
`node scripts/test-restore.cjs` with `zstd` on PATH to check raw and compressed
states, overlapping copies, zero pages, truncated input, and WebAssembly memory growth.

To measure a local Windows snapshot, run `node scripts/benchmark-state.cjs --save`
with Node.js 24 or newer. This reports restore time, process peak RSS, a SHA-256
hash of guest RAM, and in-memory save time without starting Windows or changing
the saved state. Run each comparison in a fresh process on the same image.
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
