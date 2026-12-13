#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

ROOT=$PWD
V86_COMMIT=${V86_COMMIT:-9457e7a2f6890f3133bb6ac0f749e588f63c4c36}
WORKDIR=${V86_WORKDIR:-build/v86-src}
CLOSURE_SHA256=64f161c65a3dba42c9a4f5a79db335ac0e757fcba486cd7928205ac4c258ef08
CLOSURE_URL=https://repo.maven.apache.org/maven2/com/google/javascript/closure-compiler/v20210601/closure-compiler-v20210601.jar

# Use a dedicated source checkout. Reapply only the patch we recognize.
mkdir -p "$WORKDIR"
cd "$WORKDIR"
if [ ! -e .git ]; then
  git init -q
  git remote add origin https://github.com/copy/v86.git
  git sparse-checkout init --cone
  git sparse-checkout set .cargo src tools config lib gen
fi
if ! git cat-file -e "$V86_COMMIT^{commit}" 2>/dev/null; then
  git fetch --depth=1 --filter=blob:none origin "$V86_COMMIT"
fi
patch="$ROOT/patches/v86-performance.patch"
if ! git diff --quiet || ! git diff --cached --quiet; then
  if ! git diff --cached --quiet || ! git diff --abbrev=8 | sed 's/^ $//' | cmp -s - <(sed 's/^ $//' "$patch"); then
    echo "Unrecognized changes in $WORKDIR. Use a clean V86_WORKDIR." >&2
    exit 1
  fi
  git apply --reverse "$patch"
fi
git checkout --detach "$V86_COMMIT"
git apply "$patch"

mkdir -p closure-compiler
if [ ! -f closure-compiler/compiler.jar ] || ! printf '%s  %s\n' "$CLOSURE_SHA256" closure-compiler/compiler.jar | sha256sum -c - >/dev/null 2>&1; then
  curl -L --fail --silent --show-error -o closure-compiler/compiler.jar "$CLOSURE_URL"
  printf '%s  %s\n' "$CLOSURE_SHA256" closure-compiler/compiler.jar | sha256sum -c -
fi

# The JS dispatch table and Rust JIT must agree on the number of slots.
nix shell nixpkgs#openjdk nixpkgs#llvmPackages.clang-unwrapped -c make build/libv86.js build/v86.wasm
cp build/libv86.js build/v86.wasm "$ROOT/assets/v86/"
node "$ROOT/scripts/test-input.cjs"
printf '[glasspane] built JavaScript and WebAssembly from v86 %s\n' "$V86_COMMIT"
