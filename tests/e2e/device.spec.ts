/**
 * The configurator served by `ark32-cli serve`, driven as a user would: in the
 * simulator by default, on a bench device with E2E_BASE_URL, and through ARK-OS's
 * iframe with E2E_FRAME_PAGE. See `playwright.config.ts`.
 */

import { expect, test, type FrameLocator, type Page } from '@playwright/test';

const ESCS = Number(process.env.E2E_ESCS ?? 4);
const FRAME_PAGE = process.env.E2E_FRAME_PAGE;

interface BridgeStatus {
    connected: boolean
    claimed: boolean
    releaseAt: number | null
    simulated: boolean
}

/** The configurator, whether it is the page or framed in ARK-OS's. */
async function open (page: Page) {
    if (FRAME_PAGE) {
        await page.goto(FRAME_PAGE);
        return page.frameLocator('iframe');
    }
    await page.goto('.');
    return page;
}

/**
 * Press Connect until the session is up. On PX4 the first press is refused, since
 * the board answers MAVLink on USB until "Set it up" sets SYS_USB_AUTO=1 and
 * reboots it, and every session starts that way: the last one's release handed
 * the board back to MAVLink.
 */
async function connect (app: Page | FrameLocator): Promise<void> {
    const disconnect = app.getByRole('button', { name: 'Disconnect' });
    await app.getByRole('button', { name: 'Connect' }).click();
    const setUp = app.getByRole('button', { name: 'Set it up' });
    await expect(disconnect.or(setUp)).toBeVisible({ timeout: 30_000 });
    if (await disconnect.isVisible()) {
        return;
    }
    await setUp.click();
    await expect(app.getByText('PX4 set up for ESC passthrough').first()).toBeVisible({ timeout: 30_000 });
    await expect(async () => {
        if (!(await disconnect.isVisible())) {
            await app.getByRole('button', { name: 'Connect' }).click({ timeout: 2000 }).catch(() => undefined);
        }
        await expect(disconnect).toBeVisible({ timeout: 15_000 });
    }).toPass({ timeout: 90_000, intervals: [5000] });
}

async function status (page: Page): Promise<BridgeStatus> {
    const base = test.info().project.use.baseURL as string;
    const response = await page.request.get(new URL('api/bridge', base).toString());
    expect(response.ok()).toBe(true);
    return await response.json() as BridgeStatus;
}

test.afterEach(async ({ page }) => {
    // Leave the device as a bench run found it, whatever failed.
    const base = test.info().project.use.baseURL as string;
    await page.request.post(new URL('api/bridge/release', base).toString()).catch(() => undefined);
});

test('connects, reads every ESC, and gives the port back on Disconnect', async ({ page }) => {
    const app = await open(page);
    await expect(app.getByTestId('bridge-device')).toContainText('Flight controller on this device');
    if (!FRAME_PAGE) {
        await expect(page).toHaveURL(/\/configurator$/);
    }

    await connect(app);

    const during = await status(page);
    expect(during.connected).toBe(true);
    expect(during.claimed).toBe(true);
    if (!during.simulated) {
        await expect(app.getByTestId('bridge-note')).toContainText('paused while you are connected');
    }

    await app.getByRole('button', { name: 'Read', exact: true }).click();
    // Each ESC card names the firmware target the ESC reports.
    await expect.poll(async () => (await app.locator('body').innerText()).match(/ARK_4IN1_F051/g)?.length ?? 0, { timeout: 60_000 })
        .toBeGreaterThanOrEqual(ESCS);

    await app.getByRole('button', { name: 'Disconnect' }).click();
    await expect(app.getByRole('button', { name: 'Connect' })).toBeVisible({ timeout: 30_000 });
    // On a device the release first hands the flight controller back to MAVLink,
    // which on PX4 waits out a reboot.
    await expect.poll(async () => (await status(page)).claimed, { timeout: 45_000 }).toBe(false);
});

test('refuses a second browser while the first holds the flight controller', async ({ page, browser }) => {
    const first = await open(page);
    await connect(first);

    const other = await browser.newPage();
    try {
        const second = await open(other);
        await second.getByRole('button', { name: 'Connect' }).click();
        await expect(second.getByText(/another client .* is using the flight controller/).first()).toBeVisible({ timeout: 15_000 });
        await expect(second.getByRole('button', { name: 'Connect' })).toBeVisible();
    } finally {
        await other.close();
    }

    await first.getByRole('button', { name: 'Disconnect' }).click();
    await expect(first.getByRole('button', { name: 'Connect' })).toBeVisible({ timeout: 30_000 });
});
