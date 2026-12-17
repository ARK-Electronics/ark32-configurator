import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

/**
 * The device page in a real browser: `yarn test:e2e`.
 *
 * With no E2E_BASE_URL it serves the device build itself, on the simulator, so
 * run `yarn build:cli` and `yarn generate:device` first. Point E2E_BASE_URL at a
 * device (`http://pi6x.local/ark32-configurator/`) for a bench run, and E2E_FRAME_PAGE at the
 * ARK-OS page that frames it (`http://pi6x.local/esc-page`) to go through the
 * iframe. Uses the system Chrome, so nothing is downloaded.
 */
const root = fileURLToPath(new URL('../..', import.meta.url));
const port = 3167;
const local = !process.env.E2E_BASE_URL;

export default defineConfig({
    testDir: '.',
    timeout: 120_000,
    workers: 1,
    reporter: [['list']],
    use: {
        channel: 'chrome',
        baseURL: process.env.E2E_BASE_URL ?? `http://127.0.0.1:${port}/ark32-configurator/`,
        trace: 'retain-on-failure'
    },
    webServer: local
        ? {
            command: `node packages/ark32-cli/dist/ark32-cli.mjs --sim --fc betaflight serve --listen 127.0.0.1:${port} --ui .output/device --release-after 5`,
            cwd: root,
            url: `http://127.0.0.1:${port}/ark32-configurator/api/health`,
            reuseExistingServer: false,
            stdout: 'pipe',
            stderr: 'pipe'
        }
        : undefined
});
