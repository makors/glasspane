#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

V86_COMMIT=${V86_COMMIT:-9457e7a2}
WORKDIR=${V86_WORKDIR:-build/v86-src}
CLOSURE_SHA256=64f161c65a3dba42c9a4f5a79db335ac0e757fcba486cd7928205ac4c258ef08
CLOSURE_URL=https://repo1.maven.org/maven2/com/google/javascript/closure-compiler/v20210601/closure-compiler-v20210601.jar

if [ ! -d "$WORKDIR/.git" ]; then
  rm -rf "$WORKDIR"
  git clone --filter=blob:none --sparse https://github.com/copy/v86.git "$WORKDIR"
fi

cd "$WORKDIR"
git fetch --filter=blob:none origin "$V86_COMMIT"
git checkout --detach "$V86_COMMIT"
git sparse-checkout set .cargo src tools build config lib gen
git reset --hard "$V86_COMMIT"
git apply --check ../../patches/v86-performance.patch
git apply ../../patches/v86-performance.patch

mkdir -p closure-compiler
if [ ! -f closure-compiler/compiler.jar ] || ! printf '%s  %s\n' "$CLOSURE_SHA256" closure-compiler/compiler.jar | sha256sum -c - >/dev/null 2>&1; then
  curl -L --fail --silent --show-error -o closure-compiler/compiler.jar "$CLOSURE_URL"
  printf '%s  %s\n' "$CLOSURE_SHA256" closure-compiler/compiler.jar | sha256sum -c -
fi

nix shell nixpkgs#openjdk -c make build/libv86.js
cp build/libv86.js ../../assets/v86/libv86.js
printf '[glasspane] built assets/v86/libv86.js from v86 %s with patches/v86-performance.patch\n' "$V86_COMMIT"
