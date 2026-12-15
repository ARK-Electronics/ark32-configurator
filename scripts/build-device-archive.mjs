#!/usr/bin/env node
/**
 * The archive a companion computer installs to run `ark32-cli serve`:
 * `node scripts/build-device-archive.mjs --ui DIR [--out DIR]`.
 *
 *   ark32-cli.mjs                 the bundled CLI (Node 20 or newer)
 *   node_modules/serialport   its native runtime, with prebuilds for every platform
 *   ui/                       the device build of the app (`yarn generate:device`)
 *
 * Unlike the per-target standalone binaries this embeds no Node: ARK-OS already
 * ships one and runs `node ark32-cli.mjs serve`, so the archive is a few MB, and since
 * `@serialport/bindings-cpp` carries prebuilds for every target inside its own
 * package, one archive serves arm64 and x64 alike. `ark32-cli serve` finds `ui/` beside
 * the bundle, and the bundle's `import('serialport')` finds `node_modules/`.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stageRuntime } from './stage-runtime.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = dirname(here);
const pkgDir = join(repo, 'packages', 'ark32-cli');

const flag = (name) => {
    const index = process.argv.indexOf(name);
    return index === -1 ? null : process.argv[index + 1] ?? null;
};
const ui = flag('--ui') ? resolve(flag('--ui')) : null;
const out = resolve(flag('--out') ?? join(pkgDir, 'dist', 'device'));
if (!ui || !existsSync(join(ui, 'index.html'))) {
    throw new Error(`--ui ${ui ?? '(missing)'} has no index.html; run 'yarn generate:device' first`);
}

execFileSync(process.execPath, [join(here, 'build-cli.mjs')], { stdio: 'inherit' });

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(join(pkgDir, 'dist', 'ark32-cli.mjs'), join(out, 'ark32-cli.mjs'));
const staged = stageRuntime(repo, 'serialport', join(out, 'node_modules'));
cpSync(ui, join(out, 'ui'), { recursive: true });

const version = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version;
writeFileSync(join(out, 'README.txt'), `ark32-cli ${version} -- for a companion computer whose USB holds the flight controller

  node ark32-cli.mjs serve --device '/dev/serial/by-id/*ARK*-if00' --exclude '*_BL_*'
  node ark32-cli.mjs --help

Needs Node 20 or newer. Keep ark32-cli.mjs, node_modules/ and ui/ together.
`);

process.stdout.write(`ark32-cli ${version} device archive in ${out}\n`);
process.stdout.write(`  node_modules/  ${staged.length} packages\n`);
process.stdout.write(`  ui/  from ${ui}\n`);
