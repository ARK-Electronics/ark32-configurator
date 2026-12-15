#!/usr/bin/env node
/**
 * Build the configurator copy `ark32-cli serve` ships: `yarn generate:device [--out DIR]`.
 *
 * The hosted build with three differences, all set in `nuxt.config.ts` from
 * ARK32_DEVICE_BUILD: served under `/ark32-configurator/`, no service worker or analytics, and
 * the icons bundled. Output goes to `.output/device` (or `--out`), the `ui`
 * directory a release archive puts beside `ark32-cli`.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outFlag = process.argv.indexOf('--out');
const out = outFlag > 0 ? resolve(process.argv[outFlag + 1]) : join(root, '.output', 'device');

const env = {
    ...process.env,
    ARK32_DEVICE_BUILD: '1',
    NUXT_APP_BASE_URL: '/ark32-configurator/',
    NUXT_TELEMETRY_DISABLED: '1',
    // Prisma's client is generated at build time and needs a URL to parse; the
    // device copy never opens a database.
    DATABASE_URL: process.env.DATABASE_URL || 'mysql://build:build@localhost:3306/build'
};

const run = (command, args) => execFileSync(command, args, { cwd: root, env, stdio: 'inherit' });
run(process.execPath, [join(root, 'scripts', 'gen-eeprom-layout.mjs')]);
run('yarn', ['nuxt', 'prepare']);
run('yarn', ['prisma', 'generate']);
run('yarn', ['nuxt', 'generate']);

const built = join(root, '.output', 'public');
if (!existsSync(join(built, 'index.html'))) {
    throw new Error(`nuxt generate left no ${join(built, 'index.html')}`);
}
if (out !== built) {
    rmSync(out, { recursive: true, force: true });
    cpSync(built, out, { recursive: true });
}
process.stdout.write(`device UI in ${out}\n`);
