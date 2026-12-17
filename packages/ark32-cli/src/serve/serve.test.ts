/**
 * `ark32-cli serve` end to end, in-process: a real HTTP server and real sockets, the
 * simulated FC behind the bridge on the system clock, and a real `Am32Session`
 * on a {@link WebSocketTransport} in front of it -- the browser's whole path
 * except the browser.
 */

import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createSystemClock } from 'am32-core/clock';
import { bundledSchemaInfo } from 'am32-core/eeprom/schema-loader';
import { flightControllerReleaseFrame } from 'am32-core/fc/release';
import { Am32Session } from 'am32-core/session';
import { encodeMavlink2 } from 'am32-core/fc/mavlink';
import type { Transport } from 'am32-core/transport';
import { createSimHarnessOn } from 'am32-sim/harness';
import { BridgeError, WebSocketTransport, type WebSocketLike } from 'am32-ws';
import type { BridgeStatus } from 'am32-ws/protocol';
import { fileClaimState, startServe, type RunningServe, type ServeConfig } from './index';

const running: RunningServe[] = [];
afterEach(async () => {
    await Promise.all(running.splice(0).map(server => server.stop()));
});

function scratch (): string {
    return mkdtempSync(join(tmpdir(), 'ark32-cli-serve-'));
}

async function serve (overrides: Partial<ServeConfig> = {}) {
    const dir = scratch();
    const hooks = join(dir, 'hooks.log');
    const harness = createSimHarnessOn(createSystemClock(), { profile: 'betaflight', escCount: 4 });
    const server = await startServe({
        host: '127.0.0.1',
        port: 0,
        base: '/ark32-configurator/',
        uiDir: null,
        device: null,
        sim: { transport: harness.transport, description: 'simulated betaflight' },
        claimCommand: `echo claim >> ${hooks}`,
        releaseCommand: `echo release >> ${hooks}`,
        releaseAfterMs: 60_000,
        restoreMavlink: false,
        firmware: { owner: 'ARK-Electronics', repo: 'ARK32', token: null },
        loadSchema: () => Promise.resolve(bundledSchemaInfo()),
        openPort: () => Promise.reject(new Error('no ports in this test')),
        log: () => {},
        ...overrides
    });
    running.push(server);
    const url = new URL(server.url);
    const socketUrl = `ws://${url.host}/ark32-configurator/ws`;
    return {
        server,
        harness,
        socketUrl,
        http: (path: string, init?: RequestInit) => fetch(`http://${url.host}/ark32-configurator${path}`, init),
        hooks: () => {
            try {
                return readFileSync(hooks, 'utf8').trim().split('\n').filter(Boolean);
            } catch {
                return [];
            }
        }
    };
}

const transportTo = (url: string, headers?: Record<string, string>) => new WebSocketTransport({
    url,
    createSocket: socketUrl => new WebSocket(socketUrl, { headers }) as unknown as WebSocketLike
});

const status = async (rig: Awaited<ReturnType<typeof serve>>) => await (await rig.http('/api/bridge')).json() as BridgeStatus;

const until = async (check: () => boolean | Promise<boolean>, ms = 3000) => {
    const deadline = Date.now() + ms;
    while (!(await check())) {
        if (Date.now() > deadline) {
            throw new Error('condition not met in time');
        }
        await new Promise(resolve => setTimeout(resolve, 20));
    }
};

describe('ark32-cli serve', () => {
    it('runs a whole session over the bridge: connect, passthrough, read every ESC', async () => {
        const rig = await serve();
        const session = new Am32Session({ transport: transportTo(rig.socketUrl), passthroughSettleMs: 0 });

        const fc = await session.connect();
        expect(fc.variant).toBe('betaflight');
        expect(await session.enterPassthrough()).toBe(4);
        const results = await session.enumerate();
        expect(results.filter(r => r.ok)).toHaveLength(4);
        expect((await status(rig)).connected).toBe(true);

        await session.disconnect();
        await until(async () => !(await status(rig)).connected);
        expect(rig.hooks()).toEqual(['claim']);
    }, 30_000);

    it('ends every session with the release frame, even one the client abandoned', async () => {
        const rig = await serve();
        const transport = transportTo(rig.socketUrl);
        await transport.open({ baudRate: 115200 });
        // No disconnect, no exit: the tab was closed.
        await transport.close();

        const frame = [...flightControllerReleaseFrame()];
        await until(() => rig.harness.transport.writes.some(write => write.length === frame.length && write.every((b, i) => b === frame[i])));
        await until(() => !rig.harness.transport.isOpen);
    });

    it('records the claim while it is held', async () => {
        const marker = join(scratch(), 'claim');
        const rig = await serve({ claimState: fileClaimState(marker) });
        const held = () => fileClaimState(marker).isSet();
        expect(await held()).toBe(false);

        const transport = transportTo(rig.socketUrl);
        await transport.open({ baudRate: 115200 });
        await until(held);
        await transport.close();
        await rig.http('/api/bridge/release', { method: 'POST' });
        expect(await held()).toBe(false);
    });

    it('gives the flight controller back before serving when the last run died holding the port', async () => {
        const marker = join(scratch(), 'claim');
        writeFileSync(marker, '1234\n');

        const rig = await serve({ claimState: fileClaimState(marker) });

        // What the dead run's teardown and release would have done, done before
        // the server listened: claim, the release frame, release.
        const frame = [...flightControllerReleaseFrame()];
        expect(rig.harness.transport.writes.some(write => write.length === frame.length && write.every((b, i) => b === frame[i]))).toBe(true);
        expect(rig.hooks()).toEqual(['claim', 'release']);
        expect(await fileClaimState(marker).isSet()).toBe(false);
        expect((await status(rig)).claimed).toBe(false);
    });

    it('keeps the claim after the socket closes, and gives it back on request', async () => {
        const rig = await serve();
        const transport = transportTo(rig.socketUrl);
        await transport.open({ baudRate: 115200 });
        await transport.close();

        // The socket closes first; the release frame and the port close follow.
        await until(async () => (await status(rig)).releaseAt !== null);
        const lingering = await status(rig);
        expect(lingering.connected).toBe(false);
        expect(lingering.claimed).toBe(true);
        expect(lingering.releaseAt).not.toBeNull();

        const released = await rig.http('/api/bridge/release', { method: 'POST' });
        expect(released.status).toBe(200);
        expect(((await released.json()) as BridgeStatus).claimed).toBe(false);
        expect(rig.hooks()).toEqual(['claim', 'release']);
    });

    it('releases by itself when no client returns', async () => {
        const rig = await serve({ releaseAfterMs: 300 });
        const transport = transportTo(rig.socketUrl);
        await transport.open({ baudRate: 115200 });
        await transport.close();

        await until(() => rig.hooks().length === 2);
        expect(rig.hooks()).toEqual(['claim', 'release']);
    });

    it('releases a claim whose client left while the claim command ran', async () => {
        const dir = scratch();
        const hooks = join(dir, 'slow.log');
        const rig = await serve({
            claimCommand: `sleep 0.5; echo claim >> ${hooks}`,
            releaseCommand: `echo release >> ${hooks}`,
            releaseAfterMs: 300
        });
        const socket = new WebSocket(`${rig.socketUrl}?baud=115200`);
        await new Promise(resolve => socket.once('open', resolve));
        socket.terminate();

        await until(() => {
            try {
                return readFileSync(hooks, 'utf8') === 'claim\nrelease\n';
            } catch {
                return false;
            }
        });
        expect(rig.harness.transport.isOpen).toBe(false);
    });

    it('releases when the server stops', async () => {
        const rig = await serve();
        const transport = transportTo(rig.socketUrl);
        await transport.open({ baudRate: 115200 });
        await rig.server.stop();
        running.splice(running.indexOf(rig.server), 1);
        expect(rig.hooks()).toEqual(['claim', 'release']);
    });

    it('serves one client at a time', async () => {
        const rig = await serve();
        const first = transportTo(rig.socketUrl);
        await first.open({ baudRate: 115200 });

        const error = await transportTo(rig.socketUrl).open({ baudRate: 115200 }).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(BridgeError);
        expect((error as BridgeError).code).toBe('busy');

        const refused = await rig.http('/api/bridge/release', { method: 'POST' });
        expect(refused.status).toBe(409);
        await first.close();
    });

    it('refuses a page from another origin, but not a non-browser client', async () => {
        const rig = await serve();
        const foreign = await transportTo(rig.socketUrl, { Origin: 'http://evil.example' }).open({ baudRate: 115200 }).catch((e: unknown) => e);
        expect(foreign).toBeInstanceOf(BridgeError);
        expect(rig.hooks()).toEqual([]);

        const host = new URL(rig.socketUrl).host;
        const same = transportTo(rig.socketUrl, { Origin: `http://${host}` });
        await same.open({ baudRate: 115200 });
        await same.close();

        const release = await rig.http('/api/bridge/release', { method: 'POST', headers: { Origin: 'http://evil.example' } });
        expect(release.status).toBe(403);
    });

    it('does not open the port when the claim fails', async () => {
        const rig = await serve({ claimCommand: 'echo "the vehicle is armed" >&2; false' });
        const error = await transportTo(rig.socketUrl).open({ baudRate: 115200 }).catch((e: unknown) => e);
        expect(error).toMatchObject({ code: 'claim' });
        expect((error as Error).message).toContain('the vehicle is armed');
        expect(rig.harness.transport.isOpen).toBe(false);
    });

    it('says so when no device matches, after waiting for one to appear', async () => {
        const dir = scratch();
        const rig = await serve({ sim: null, device: { pattern: join(dir, '*ARK*-if00'), exclude: [] }, deviceWaitMs: 300 });
        const error = await transportTo(rig.socketUrl).open({ baudRate: 115200 }).catch((e: unknown) => e);
        expect(error).toMatchObject({ code: 'no-device' });
    });

    const px4Rig = async () => {
        const dir = scratch();
        const device = join(dir, 'usb-ARK_ARK_Pi6X.x_0-if00');
        writeFileSync(device, '');
        const hooks = join(dir, 'hooks.log');
        const board = new FakePx4Board();
        const rig = await serve({
            sim: null,
            device: { pattern: join(dir, '*ARK*-if00'), exclude: [] },
            restoreMavlink: true,
            releaseCommand: `echo release >> ${hooks}`,
            openPort: () => Promise.resolve(board.open())
        });
        const released = () => {
            try {
                return readFileSync(hooks, 'utf8') === 'release\n';
            } catch {
                return false;
            }
        };
        return { rig, board, released };
    };

    it('hands a PX4 board back to MAVLink on SYS_USB_AUTO=2 before releasing', async () => {
        const { rig, board, released } = await px4Rig();
        const transport = transportTo(rig.socketUrl);
        await transport.open({ baudRate: 115200 });
        await transport.close();
        expect((await rig.http('/api/bridge/release', { method: 'POST' })).status).toBe(200);

        await until(() => board.usbAuto === 2, 8000);
        await until(released);
        expect(board.ports).toHaveLength(2);
        expect(board.ports.every(port => !port.isOpen)).toBe(true);
    }, 15_000);

    it('so the next PX4 session meets MAVLink, and needs px4-setup again', async () => {
        const { rig, board, released } = await px4Rig();
        const first = transportTo(rig.socketUrl);
        await first.open({ baudRate: 115200 });
        await first.close();
        await rig.http('/api/bridge/release', { method: 'POST' });
        await until(released, 8000);
        expect(board.talking).toBe(true);

        const session = new Am32Session({ transport: transportTo(rig.socketUrl), passthroughSettleMs: 0 });
        const error = await session.connect().catch((e: unknown) => e);
        expect(error).toMatchObject({ px4UsbInMavlink: true });
        await session.disconnect().catch(() => undefined);
    }, 30_000);

    it('serves the UI under the base path, with the SPA shell for client routes', async () => {
        const ui = scratch();
        writeFileSync(join(ui, 'index.html'), 'index');
        writeFileSync(join(ui, '200.html'), 'shell');
        mkdirSync(join(ui, '_nuxt'));
        writeFileSync(join(ui, '_nuxt', 'app.js'), 'js');
        const rig = await serve({ uiDir: ui });

        expect(await (await rig.http('/')).text()).toBe('index');
        expect(await (await rig.http('/configurator')).text()).toBe('shell');
        const asset = await rig.http('/_nuxt/app.js');
        expect(asset.headers.get('cache-control')).toContain('immutable');
        expect((await rig.http('/_nuxt/missing.js')).status).toBe(404);
        expect((await rig.http('/api/nope')).status).toBe(404);
        expect((await rig.http('/api/eeprom/ARK_4IN1_F051?version=3')).status).toBe(503);
        expect(await (await rig.http('/api/sponsors')).json()).toEqual({ data: [] });
    });
});

class Px4Port implements Transport {
    isOpen = true;
    private timer: NodeJS.Timeout | null = null;
    private readonly listeners = new Set<(chunk: Uint8Array) => void>();

    constructor (private readonly board: FakePx4Board) {
        if (board.talking) {
            this.beat();
        }
    }

    open (): Promise<void> {
        this.isOpen = true;
        return Promise.resolve();
    }

    close (): Promise<void> {
        this.isOpen = false;
        if (this.timer) {
            clearInterval(this.timer);
        }
        return Promise.resolve();
    }

    onData (cb: (chunk: Uint8Array) => void): () => void {
        this.listeners.add(cb);
        return () => this.listeners.delete(cb);
    }

    write (data: Uint8Array): Promise<void> {
        if (data[0] === 0xFD && data[7] === 0 && !this.board.talking) {
            this.board.talking = true;
            this.beat();
        } else if (data[0] === 0xFD && data[7] === 23 && this.board.talking) {
            this.board.usbAuto = new DataView(data.buffer, data.byteOffset + 10).getInt32(0, true);
            const value = new Uint8Array(25);
            new DataView(value.buffer).setInt32(0, this.board.usbAuto, true);
            value[4] = 1;
            value.set(Array.from('SYS_USB_AUTO', c => c.charCodeAt(0)), 8);
            value[24] = 6;
            setTimeout(() => this.emit(encodeMavlink2(22, value)), 10);
        }
        return Promise.resolve();
    }

    private beat () {
        const heartbeat = Uint8Array.from([0, 0, 0, 0, 2, 12, 0, 3, 3]);
        this.timer = setInterval(() => this.emit(encodeMavlink2(0, heartbeat)), 200);
    }

    private emit (bytes: Uint8Array) {
        if (!this.isOpen) {
            return;
        }
        for (const listener of this.listeners) {
            listener(bytes);
        }
    }
}

/**
 * A PX4 board after an ESC session's reboot, on SYS_USB_AUTO=1: silent until a host
 * sends a heartbeat, then MAVLink for the rest of the boot, echoing PARAM_SET and
 * ignoring MSP. Each open is a new port on the same board. Real time.
 */
class FakePx4Board {
    talking = false;
    usbAuto = 1;
    readonly ports: Px4Port[] = [];

    open (): Px4Port {
        const port = new Px4Port(this);
        this.ports.push(port);
        return port;
    }
}
