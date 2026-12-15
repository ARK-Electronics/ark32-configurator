/**
 * `ark32-cli serve`: the configurator for a flight controller wired to this machine,
 * served to browsers on other machines.
 *
 * Built for a companion computer whose USB holds the flight controller (ARK-OS
 * on a Pi6X or a Jetson carrier), where Web Serial cannot help: it opens ports on
 * the viewer's computer, and a plain `http://` page does not get it at all. So the
 * session runs in the browser as it always does, over a WebSocket this server
 * pipes to the port (`bridge.ts`), and the server also hands out the static UI
 * and the routes it calls.
 */

import { exec } from 'node:child_process';
import { access, readdir } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { createSystemClock } from 'am32-core/clock';
import { handBackUsbMavlink } from 'am32-core/fc/mavlink';
import { RELEASE_SETTLE_MS, flightControllerReleaseFrame } from 'am32-core/fc/release';
import type { LoadedSchema } from 'am32-core/eeprom/schema-loader';
import type { Transport } from 'am32-core/transport';
import type { BridgeStatus } from 'am32-ws/protocol';
import type { FirmwareSource } from '../env';
import { Bridge, UpstreamError, type Upstream } from './bridge';
import { Catalog } from './catalog';
import { ClaimManager, type CommandResult } from './claim';
import { resolveDevice, type DevicePattern } from './device';
import { createBridgeServer } from './server';

export interface ServeConfig {
    host: string
    port: number
    base: string
    uiDir: string | null
    /** The device to bridge, or null when `sim` is set. */
    device: DevicePattern | null
    /** A simulated FC in-process, for testing without hardware. */
    sim: { transport: Transport, description: string } | null
    claimCommand: string | null
    releaseCommand: string | null
    releaseAfterMs: number
    /** See {@link handBack}. */
    restoreMavlink: boolean
    firmware: FirmwareSource
    loadSchema: () => Promise<LoadedSchema>
    openPort: (path: string, baudRate: number, onError: (error: Error) => void) => Promise<Transport>
    log: (message: string) => void
    /** How long a connect waits for the device to appear, e.g. mid-reboot. */
    deviceWaitMs?: number
}

export interface RunningServe {
    url: string
    /** Stop listening, drop the client and release the claim. */
    stop(): Promise<void>
}

const DEVICE_POLL_MS = 250;
/** Covers a PX4 board's reboot after "Set it up", bootloader wait included. */
const DEFAULT_DEVICE_WAIT_MS = 10_000;
/**
 * PX4's `esc_4way` ends a session once the host's DTR has been low for 1 s, then
 * reboots; reopening the port sooner raises DTR again and keeps the session, and
 * the motor outputs, stopped.
 */
const SESSION_END_QUIET_MS = 2500;
/** A PX4 reboot, its bootloader's wait and its boot, with room to spare. */
const HANDBACK_TIMEOUT_MS = 30_000;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const deviceFs = {
    readdir: (path: string) => readdir(path),
    exists: (path: string) => access(path).then(() => true, () => false)
};

export function runCommand (command: string): Promise<CommandResult> {
    return new Promise((resolve) => {
        exec(command, { timeout: 30_000 }, (error, stdout, stderr) => {
            resolve({ ok: error === null, output: `${stdout}${stderr}`.trim() });
        });
    });
}

/**
 * Before the port goes back to the device's MAVLink router: open it once more and
 * leave the flight controller talking MAVLink (`am32-core/fc/mavlink`
 * `handBackUsbMavlink`). A PX4 session leaves the board on `SYS_USB_AUTO=1`, and
 * a router that only forwards would never hear from it again, at this boot or the
 * next. Retries across the reboot that ends a PX4 session; gives up after
 * {@link HANDBACK_TIMEOUT_MS} and lets the release go ahead.
 */
async function handBack (config: ServeConfig): Promise<void> {
    const spec = config.device as DevicePattern;
    const clock = createSystemClock();
    await sleep(SESSION_END_QUIET_MS);
    const deadline = Date.now() + HANDBACK_TIMEOUT_MS;
    let lastError = 'no flight controller port appeared';
    while (Date.now() < deadline) {
        const path = await resolveDevice(spec, deviceFs);
        if (!path) {
            await sleep(DEVICE_POLL_MS);
            continue;
        }
        let transport: Transport | null = null;
        try {
            transport = await config.openPort(path, 115200, () => {});
            const result = await handBackUsbMavlink(transport, {
                clock,
                log: message => config.log(`handback: ${message}`),
                timeoutMs: Math.max(1000, deadline - Date.now())
            });
            config.log(result.restored
                ? 'handback: PX4 is back on SYS_USB_AUTO=2'
                : `handback: the flight controller (MAVLink autopilot ${result.autopilot}) is talking MAVLink`);
            return;
        } catch (error) {
            // The port can vanish under us as a PX4 board reboots; try again.
            lastError = error instanceof Error ? error.message : String(error);
        } finally {
            await transport?.close().catch(() => {});
        }
        await sleep(500);
    }
    config.log(`handback: gave up (${lastError}); releasing anyway`);
}

export async function startServe (config: ServeConfig): Promise<RunningServe> {
    const claims = new ClaimManager({
        claimCommand: config.claimCommand,
        releaseCommand: config.releaseCommand,
        releaseAfterMs: config.releaseAfterMs,
        runCommand,
        beforeRelease: config.restoreMavlink && !config.sim ? () => handBack(config) : undefined,
        timers: { now: () => Date.now(), setTimeout: (cb, ms) => setTimeout(cb, ms), clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout) },
        log: config.log
    });

    const openUpstream = async (baudRate: number, onError: (error: Error) => void): Promise<Upstream> => {
        if (config.sim) {
            await config.sim.transport.open({ baudRate });
            return { transport: config.sim.transport, device: config.sim.description };
        }
        const spec = config.device as DevicePattern;
        const deadline = Date.now() + (config.deviceWaitMs ?? DEFAULT_DEVICE_WAIT_MS);
        let path = await resolveDevice(spec, deviceFs);
        while (!path && Date.now() < deadline) {
            await sleep(DEVICE_POLL_MS);
            path = await resolveDevice(spec, deviceFs);
        }
        if (!path) {
            throw new UpstreamError('no-device', `no flight controller port matches ${spec.pattern}; is it plugged in and powered?`);
        }
        try {
            return { transport: await config.openPort(path, baudRate, onError), device: path };
        } catch (error) {
            throw new UpstreamError('open', `could not open ${path}: ${error instanceof Error ? error.message : String(error)}`);
        }
    };

    const bridge = new Bridge({
        claims,
        openUpstream,
        releaseFrame: flightControllerReleaseFrame(),
        releaseSettleMs: RELEASE_SETTLE_MS,
        sleep,
        log: config.log
    });

    const status = async (): Promise<BridgeStatus> => ({
        device: config.sim ? config.sim.description : (config.device as DevicePattern).pattern,
        resolved: config.sim ? config.sim.description : await resolveDevice(config.device as DevicePattern, deviceFs),
        connected: bridge.connected,
        claimed: claims.isClaimed,
        releaseAt: claims.releaseAt,
        releaseAfterSeconds: Math.round(config.releaseAfterMs / 1000),
        simulated: config.sim !== null
    });

    const catalog = new Catalog({
        owner: config.firmware.owner,
        repo: config.firmware.repo,
        token: config.firmware.token,
        fetch: (url, init) => fetch(url, init),
        now: () => Date.now()
    });

    const { server, closeSockets } = createBridgeServer({
        base: config.base,
        uiDir: config.uiDir,
        bridge,
        claims,
        catalog,
        loadSchema: config.loadSchema,
        status,
        log: config.log
    });

    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
            server.off('error', reject);
            resolve();
        });
    });

    const address = server.address() as AddressInfo;
    const url = `http://${address.family === 'IPv6' ? `[${address.address}]` : address.address}:${address.port}${config.base}`;
    config.log(`serving ${config.uiDir ?? 'the API only'} at ${url}, bridging ${config.sim ? config.sim.description : (config.device as DevicePattern).pattern}`);

    return {
        url,
        stop: async () => {
            const closed = new Promise<void>(resolve => server.close(() => resolve()));
            server.closeAllConnections();
            closeSockets();
            await bridge.idle;
            await claims.release();
            await closed;
        }
    };
}
