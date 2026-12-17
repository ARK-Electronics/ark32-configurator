/**
 * The one file that binds `run()` to a real process.
 *
 * `node:fs` and `am32-node` are reached from here and nowhere else, which is what
 * lets `run.test.ts` drive every command with an in-memory filesystem and no
 * serial port.
 *
 * The interesting part is the error translation. `am32-node` reports "the native
 * module will not load" and "the OS refused to open that path" as plain errors,
 * because a transport should not know what an exit code is. But both mean the same
 * thing to a caller -- *the flight controller is not reachable, so nothing about
 * the ESCs is known* -- which is exit code 2. Wrapping them in
 * `SessionError('transport')` here is what makes `exitCodeForError` come to that
 * conclusion without a special case, and keeps the mapping in one table.
 */

import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { WebSocket } from 'ws';
import { WebSocketTransport, bridgeApiUrl, type WebSocketLike } from 'am32-ws';
import { loadNodeSchema } from 'am32-node/eeprom-schema';
import { SessionError, describeError } from 'am32-core/errors';
import { DEFAULT_FIRMWARE_OWNER, DEFAULT_FIRMWARE_REPO } from 'am32-core/releases';
import type { Transport } from 'am32-core/transport';
import { listSerialPorts, openNodeTransport } from 'am32-node';
import type { NodePortInfo } from 'am32-node/serialport-types';
import { isBridgeUrl, type CliEnv, type EmulateRequest, type OpenPortRequest, type ServeRequest } from './env';
import { fileClaimState, startServe } from './serve';
import { VERSION } from './version';

/**
 * A writer that survives `ark32-cli ports | head`.
 *
 * Node does not die on SIGPIPE the way a C program does -- it turns the closed
 * pipe into an `EPIPE` write error instead. Unhandled, that propagates out of
 * `reporter.finish`, is caught by `run`'s catch-all and becomes **exit 1**: so
 * `ark32-cli get --esc 1 | head` would report a partial failure to a script under
 * `set -o pipefail`, for a pipeline that did exactly what was asked.
 *
 * Once the far end is gone there is nowhere to report anything, so a broken stream
 * becomes a silent no-op rather than an error to raise.
 */
function pipeSafeWriter (stream: NodeJS.WriteStream): (text: string) => void {
    let broken = false;
    stream.on('error', () => {
        broken = true;
    });

    return (text) => {
        if (broken) {
            return;
        }
        try {
            stream.write(text);
        } catch {
            broken = true;
        }
    };
}

/** Resolves on the first SIGINT or SIGTERM: how systemd and a terminal both stop a daemon. */
function untilStopped (): Promise<NodeJS.Signals> {
    return new Promise((resolve) => {
        const stop = (signal: NodeJS.Signals) => {
            process.off('SIGINT', stop);
            process.off('SIGTERM', stop);
            resolve(signal);
        };
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
    });
}

/**
 * The `ui` directory shipped beside the binary: next to the single-file
 * executable, or next to the bundle when run as `node ark32-cli.mjs`.
 */
async function defaultUiDir (): Promise<string | null> {
    const candidates = [dirname(process.execPath), dirname(process.argv[1] ?? '')].map(dir => join(dir, 'ui'));
    for (const dir of candidates) {
        if (await access(join(dir, 'index.html')).then(() => true, () => false)) {
            return dir;
        }
    }
    return null;
}

const firmwareSource = () => ({
    owner: process.env.GITHUB_FIRMWARE_OWNER || DEFAULT_FIRMWARE_OWNER,
    repo: process.env.GITHUB_FIRMWARE_REPO || DEFAULT_FIRMWARE_REPO,
    token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN || null
});

async function serve (request: ServeRequest): Promise<void> {
    const running = await startServe({
        host: request.host,
        port: request.port,
        base: request.base,
        uiDir: request.uiDir ?? await defaultUiDir(),
        device: request.device,
        sim: request.sim,
        claimCommand: request.claimCommand,
        releaseCommand: request.releaseCommand,
        releaseAfterMs: request.releaseAfterMs,
        restoreMavlink: request.restoreMavlink,
        claimState: request.stateFile ? fileClaimState(request.stateFile) : null,
        firmware: firmwareSource(),
        loadSchema: () => loadNodeSchema({ ...firmwareSource(), log: request.log }),
        openPort: (path, baudRate, onError) => openNodeTransport({ path, baudRate, onError }),
        log: request.log
    });
    const signal = await untilStopped();
    request.log(`${signal}: stopping`);
    await running.stop();
}

async function emulate (request: EmulateRequest): Promise<void> {
    const port = await openNodeTransport({
        path: request.tty,
        baudRate: 115200,
        onError: error => request.log(`${request.tty}: ${error.message}`)
    });
    let writes = Promise.resolve();
    port.onData(chunk => request.endpoint.receive(chunk));
    const off = request.endpoint.onTx((chunk) => {
        writes = writes.then(() => port.write(chunk)).catch(error => request.log(`write: ${describeError(error)}`));
    });
    request.log(`playing ${request.description} on ${request.tty}`);
    const signal = await untilStopped();
    request.log(`${signal}: stopping`);
    off();
    await port.close();
}

async function releaseBridge (socketUrl: string): Promise<void> {
    const response = await fetch(bridgeApiUrl(socketUrl, '/release'), {
        method: 'POST',
        signal: AbortSignal.timeout(10_000)
    });
    // 409: another client connected in the meantime, and the claim is now theirs.
    if (!response.ok && response.status !== 409) {
        throw new Error(`the bridge answered ${response.status}`);
    }
}

export function createNodeEnv (): CliEnv {
    return {
        loadSchema: () => loadNodeSchema({
            owner: process.env.GITHUB_FIRMWARE_OWNER || DEFAULT_FIRMWARE_OWNER,
            repo: process.env.GITHUB_FIRMWARE_REPO || DEFAULT_FIRMWARE_REPO,
            token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN || null
        }),
        stdout: pipeSafeWriter(process.stdout),
        stderr: pipeSafeWriter(process.stderr),

        readFile: async (path) => {
            const buffer = await readFile(path);
            // A copy rather than a view: a Buffer is a view into a pooled
            // ArrayBuffer, and the codec slices its input.
            return Uint8Array.from(buffer);
        },
        readTextFile: path => readFile(path, 'utf8'),
        writeFile: (path, data) => writeFile(path, data),
        ensureDir: async (path) => {
            await mkdir(path, { recursive: true });
        },
        joinPath: (...parts) => join(...parts),

        openPort: async (request: OpenPortRequest): Promise<Transport> => {
            try {
                if (isBridgeUrl(request.path)) {
                    const transport = new WebSocketTransport({
                        url: request.path,
                        createSocket: url => new WebSocket(url) as unknown as WebSocketLike,
                        onError: request.onError,
                        log: request.log
                    });
                    await transport.open({ baudRate: request.baudRate });
                    return transport;
                }
                return await openNodeTransport({
                    path: request.path,
                    baudRate: request.baudRate,
                    onError: request.onError,
                    log: request.log
                });
            } catch (error) {
                throw new SessionError('transport', describeError(error), { cause: error });
            }
        },

        listPorts: async (): Promise<NodePortInfo[]> => {
            try {
                return await listSerialPorts();
            } catch (error) {
                throw new SessionError('transport', describeError(error), { cause: error });
            }
        },

        httpGet: async (url, headers) => {
            const response = await fetch(url, { headers, redirect: 'follow' });
            return { status: response.status, body: await response.text() };
        },

        firmware: firmwareSource(),

        version: VERSION,

        serve,
        emulate,
        releaseBridge
    };
}
