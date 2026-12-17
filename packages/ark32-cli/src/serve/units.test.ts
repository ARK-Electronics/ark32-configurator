import { describe, expect, it, vi } from 'vitest';
import { Catalog, CatalogError } from './catalog';
import { ClaimError, ClaimManager, type ClaimTimers } from './claim';
import { globToRegExp, resolveDevice } from './device';

describe('resolveDevice', () => {
    const fs = (names: string[], existing: string[] = []) => ({
        readdir: vi.fn(() => Promise.resolve(names)),
        exists: vi.fn((path: string) => Promise.resolve(existing.includes(path)))
    });

    it('matches a glob in the last segment and skips the bootloader\'s port', async () => {
        const byId = fs([
            'usb-ARK_ARK_BL_FMU_v6X.x_0-if00',
            'usb-ARK_ARK_FMU_v6X.x_0-if00',
            'usb-ARK_ARK_FMU_v6X.x_0-if02',
            'usb-FTDI_FT232R-if00-port0'
        ]);
        const resolved = await resolveDevice({ pattern: '/dev/serial/by-id/*ARK*-if00', exclude: ['*_BL_*', '*-BL_*'] }, byId);
        expect(resolved).toBe('/dev/serial/by-id/usb-ARK_ARK_FMU_v6X.x_0-if00');
    });

    it('excludes ArduPilot\'s bootloader names too, secure ones included', async () => {
        // chibios_hwdef.py appends -BL, or -Secure-BL-v10, to the product string.
        const byId = fs(['usb-ArduPilot_ARK_PI6X-BL_3A0025-if00', 'usb-ArduPilot_ARK_PI6X-Secure-BL-v10_3A0025-if00']);
        expect(await resolveDevice({ pattern: '/dev/serial/by-id/*ARK*-if00', exclude: ['*_BL_*', '*-BL_*', '*-BL-*'] }, byId)).toBeNull();
    });

    it('takes a literal path only when it exists', async () => {
        expect(await resolveDevice({ pattern: '/dev/ttyACM0', exclude: [] }, fs([], ['/dev/ttyACM0']))).toBe('/dev/ttyACM0');
        expect(await resolveDevice({ pattern: '/dev/ttyACM1', exclude: [] }, fs([], ['/dev/ttyACM0']))).toBeNull();
    });

    it('treats a missing directory as no match', async () => {
        const missing = { readdir: vi.fn(() => Promise.reject(new Error('ENOENT'))), exists: vi.fn(() => Promise.resolve(false)) };
        expect(await resolveDevice({ pattern: '/dev/serial/by-id/*', exclude: [] }, missing)).toBeNull();
    });

    it('escapes regex characters and keeps * inside one segment', () => {
        expect(globToRegExp('*ARK*-if00').test('usb-ARK_FMU_v6X.x_0-if00')).toBe(true);
        expect(globToRegExp('a.b').test('axb')).toBe(false);
        expect(globToRegExp('*').test('a/b')).toBe(false);
    });
});

interface PendingTimer {
    at: number
    cb: () => void
}

/** Timers the test fires by hand. */
function manualTimers () {
    let now = 0;
    const pending = new Map<number, PendingTimer>();
    let next = 1;
    const timers: ClaimTimers = {
        now: () => now,
        setTimeout: (cb, ms) => {
            const id = next++;
            pending.set(id, { at: now + ms, cb });
            return id;
        },
        clearTimeout: handle => pending.delete(handle as number)
    };
    const advance = (ms: number) => {
        now += ms;
        for (const [id, timer] of [...pending]) {
            if (timer.at <= now) {
                pending.delete(id);
                timer.cb();
            }
        }
    };
    return { timers, advance, pending };
}

describe('ClaimManager', () => {
    const setup = (results: Record<string, boolean> = {}) => {
        const ran: string[] = [];
        const { timers, advance, pending } = manualTimers();
        const claims = new ClaimManager({
            claimCommand: 'claim',
            releaseCommand: 'release',
            releaseAfterMs: 60_000,
            runCommand: (command) => {
                ran.push(command);
                return Promise.resolve({ ok: results[command] ?? true, output: results[command] === false ? `${command} said no` : '' });
            },
            timers,
            log: () => {}
        });
        return { claims, ran, advance, pending };
    };

    it('claims once, however many clients come and go', async () => {
        const { claims, ran } = setup();
        await claims.claim();
        claims.scheduleRelease();
        await claims.claim();
        expect(ran).toEqual(['claim']);
        expect(claims.isClaimed).toBe(true);
        expect(claims.releaseAt).toBeNull();
    });

    it('outlives the client by the grace period, then releases', async () => {
        const { claims, ran, advance } = setup();
        await claims.claim();
        claims.scheduleRelease();
        expect(claims.releaseAt).toBe(60_000);

        advance(59_999);
        await Promise.resolve();
        expect(ran).toEqual(['claim']);

        advance(1);
        await vi.waitFor(() => expect(ran).toEqual(['claim', 'release']));
        expect(claims.isClaimed).toBe(false);
        expect(claims.releaseAt).toBeNull();
    });

    it('releases at once on request, and only once', async () => {
        const { claims, ran, pending } = setup();
        await claims.claim();
        claims.scheduleRelease();
        await claims.release();
        await claims.release();
        expect(ran).toEqual(['claim', 'release']);
        expect(pending.size).toBe(0);
    });

    it('reports a failed claim command and stays unclaimed', async () => {
        const { claims } = setup({ claim: false });
        await expect(claims.claim()).rejects.toBeInstanceOf(ClaimError);
        await expect(claims.claim()).rejects.toThrow('claim said no');
        expect(claims.isClaimed).toBe(false);
    });

    it('schedules nothing when nothing was claimed', () => {
        const { claims, pending } = setup();
        claims.scheduleRelease();
        expect(pending.size).toBe(0);
    });
});

describe('Catalog', () => {
    const releases = [
        { tag_name: 'v32.3', prerelease: false, assets: [{ name: 'ARK32_ARK_4IN1_F051_32.3.hex', browser_download_url: 'https://github.com/ARK-Electronics/ARK32/releases/download/v32.3/a.hex' }] },
        { tag_name: 'nightly', prerelease: true, assets: [{ name: 'ARK32_ARK_4IN1_F051_nightly.hex', browser_download_url: 'https://github.com/x/y/z.hex' }] },
        { tag_name: 'empty', prerelease: false, assets: [] }
    ];
    const catalog = (fetchImpl: (url: string) => Promise<Response>) => new Catalog({
        owner: 'ARK-Electronics',
        repo: 'ARK32',
        token: null,
        fetch: url => fetchImpl(url),
        now: () => 0
    });

    it('answers the hosted site\'s folder shape, prereleases on request', async () => {
        const get = vi.fn(() => Promise.resolve(new Response(JSON.stringify(releases))));
        const stable = await catalog(get).files(false);
        expect(stable.data[0]?.children.map(c => c.name)).toEqual(['v32.3']);
        expect(stable.data[0]?.children[0]?.files[0]?.url).toBe(
            `/api/github-asset?url=${encodeURIComponent('https://github.com/ARK-Electronics/ARK32/releases/download/v32.3/a.hex')}`
        );

        const all = await catalog(get).files(true);
        expect(all.data[0]?.children.map(c => c.name)).toEqual(['v32.3', 'nightly-rc']);
    });

    it('caches the list', async () => {
        const get = vi.fn(() => Promise.resolve(new Response(JSON.stringify(releases))));
        const c = catalog(get);
        await c.files(false);
        await c.files(false);
        expect(get).toHaveBeenCalledTimes(1);
    });

    it('turns an offline device into a quick 504, not a hang', async () => {
        const offline = catalog(() => Promise.reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' })));
        const error = await offline.files(false).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(CatalogError);
        expect((error as CatalogError).status).toBe(504);
        expect((error as CatalogError).message).toContain('is this device online');
    });

    it('proxies only GitHub\'s asset hosts', async () => {
        const c = catalog(() => Promise.resolve(new Response('hex', { headers: { 'content-type': 'text/plain' } })));
        await expect(c.asset('https://example.com/x.hex')).rejects.toMatchObject({ status: 400 });
        await expect(c.asset('http://github.com/x.hex')).rejects.toMatchObject({ status: 400 });
        const asset = await c.asset('https://github.com/ARK-Electronics/ARK32/releases/download/v32.3/a.hex');
        expect(new TextDecoder().decode(asset.body)).toBe('hex');
    });
});
