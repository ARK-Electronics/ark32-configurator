/**
 * `ark32-cli serve`'s HTTP side: the configurator's static UI, the handful of API
 * routes it calls, and the WebSocket the browser's session runs over.
 *
 * Meant to sit behind a reverse proxy on the same machine, which is why it binds
 * loopback by default and checks `Origin` itself: a WebSocket is exempt from the
 * same-origin policy, so without the check any page a user visits could drive
 * their flight controller.
 */

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import type { BridgeStatus } from 'am32-ws/protocol';
import type { LoadedSchema } from 'am32-core/eeprom/schema-loader';
import type { Bridge, BridgeSocket } from './bridge';
import { CatalogError, type Catalog } from './catalog';
import type { ClaimManager } from './claim';

export interface ServerOptions {
    /** URL prefix the proxy forwards, e.g. `/ark32-configurator/`. Requests may arrive with or without it. */
    base: string
    /** The configurator's static build, or null to serve the API alone. */
    uiDir: string | null
    bridge: Bridge
    claims: ClaimManager
    catalog: Catalog
    loadSchema: () => Promise<LoadedSchema>
    status: () => Promise<BridgeStatus>
    log: (message: string) => void
    /** Keepalive ping interval: nginx drops a WebSocket idle for 60 s by default. */
    pingMs?: number
}

const TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json',
    '.webmanifest': 'application/manifest+json',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.txt': 'text/plain; charset=utf-8'
};

const DEFAULT_PING_MS = 20_000;
const RELEASE_WAIT_MS = 2000;
/** A release that runs only its command answers within this; a hand-back does not wait. */
const RELEASE_ANSWER_MS = 1000;

export function stripBase (base: string, path: string): string {
    const prefix = base.replace(/\/$/, '');
    if (prefix && (path === prefix || path.startsWith(`${prefix}/`))) {
        return path.slice(prefix.length) || '/';
    }
    return path;
}

/**
 * A request with no `Origin` is a non-browser client (`ark32-cli -p ws://...`,
 * curl), which a page cannot forge. One with an `Origin` must come from a page
 * this server or its proxy served.
 */
export function originAllowed (request: IncomingMessage): boolean {
    const origin = request.headers.origin;
    if (!origin) {
        return true;
    }
    try {
        return new URL(origin).host === request.headers.host;
    } catch {
        return false;
    }
}

function json (response: ServerResponse, status: number, body: unknown): void {
    response.statusCode = status;
    response.setHeader('content-type', 'application/json');
    response.setHeader('cache-control', 'no-store');
    response.end(JSON.stringify(body));
}

export interface BridgeServer {
    server: Server
    /** Close every WebSocket: the HTTP server's own close does not reach upgraded ones. */
    closeSockets(): void
}

export function createBridgeServer (options: ServerOptions): BridgeServer {
    const sockets = new WebSocketServer({ noServer: true });
    const server = createServer((request, response) => {
        handle(request, response).catch((error: unknown) => {
            if (error instanceof CatalogError) {
                json(response, error.status, { statusCode: error.status, message: error.message });
                return;
            }
            options.log(`request failed: ${String(error)}`);
            if (!response.headersSent) {
                json(response, 500, { statusCode: 500, message: 'internal error' });
            } else {
                response.destroy();
            }
        });
    });

    const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
        const url = new URL(request.url ?? '/', 'http://localhost');
        const path = stripBase(options.base, url.pathname);

        if (path.startsWith('/api/')) {
            await api(request, response, path, url);
            return;
        }
        if (request.method !== 'GET' && request.method !== 'HEAD') {
            json(response, 405, { statusCode: 405, message: 'method not allowed' });
            return;
        }
        await staticFile(response, path);
    };

    const api = async (request: IncomingMessage, response: ServerResponse, path: string, url: URL): Promise<void> => {
        if (path === '/api/bridge' && request.method === 'GET') {
            json(response, 200, await options.status());
            return;
        }
        if (path === '/api/bridge/release' && request.method === 'POST') {
            if (!originAllowed(request)) {
                json(response, 403, { statusCode: 403, message: 'cross-origin request refused' });
                return;
            }
            // A client releasing right after it closed its socket can beat the
            // server's own close event by a moment.
            for (let waited = 0; options.bridge.connected && waited < RELEASE_WAIT_MS; waited += 50) {
                await new Promise(resolve => setTimeout(resolve, 50));
            }
            if (options.bridge.connected) {
                json(response, 409, { statusCode: 409, message: `a client (${options.bridge.remote ?? 'unknown'}) is still connected` });
                return;
            }
            // The client that asks usually closed its socket a moment ago, and the
            // port is still being handed back; release after that, not instead.
            // Answered before the release finishes: handing a PX4 board back to
            // MAVLink waits out its reboot.
            await options.bridge.idle;
            const released = options.claims.release().catch((error: unknown) => options.log(`release failed: ${String(error)}`));
            await Promise.race([released, new Promise(resolve => setTimeout(resolve, RELEASE_ANSWER_MS))]);
            json(response, 200, await options.status());
            return;
        }
        if (request.method !== 'GET') {
            json(response, 405, { statusCode: 405, message: 'method not allowed' });
            return;
        }
        switch (path) {
        case '/api/health':
            json(response, 200, { ok: true });
            return;
        case '/api/sponsors':
            json(response, 200, { data: [] });
            return;
        case '/api/files':
            json(response, 200, await options.catalog.files(url.searchParams.has('prereleases')));
            return;
        case '/api/github-asset': {
            const asset = await options.catalog.asset(url.searchParams.get('url'));
            response.statusCode = 200;
            response.setHeader('content-type', asset.contentType);
            response.setHeader('content-length', asset.body.byteLength);
            response.end(asset.body);
            return;
        }
        case '/api/eeprom-schema':
            json(response, 200, await options.loadSchema());
            return;
        }
        if (path.startsWith('/api/eeprom/')) {
            // The hosted site answers this from its object store; without one it
            // answers 503 too, and the UI falls back to the factory defaults.
            json(response, 503, { statusCode: 503, message: 'no per-board defaults catalog on this device' });
            return;
        }
        json(response, 404, { statusCode: 404, message: `no route ${path}` });
    };

    const staticFile = async (response: ServerResponse, path: string): Promise<void> => {
        if (!options.uiDir) {
            json(response, 404, { statusCode: 404, message: 'no UI is installed; serving the API only' });
            return;
        }
        const root = normalize(options.uiDir);
        let file = normalize(join(root, decodeURIComponent(path)));
        if (file !== root && !file.startsWith(root + sep)) {
            json(response, 400, { statusCode: 400, message: 'bad path' });
            return;
        }

        let info = await stat(file).catch(() => null);
        if (info?.isDirectory()) {
            file = join(file, 'index.html');
            info = await stat(file).catch(() => null);
        }
        if (!info) {
            // A client-side route (`/configurator`) loads the SPA shell; a missing
            // asset is a real 404, or a stale shell would be cached as a script.
            if (extname(path) !== '') {
                json(response, 404, { statusCode: 404, message: `no file ${path}` });
                return;
            }
            file = join(root, '200.html');
            info = await stat(file).catch(() => null);
            if (!info) {
                file = join(root, 'index.html');
                info = await stat(file).catch(() => null);
            }
            if (!info) {
                json(response, 404, { statusCode: 404, message: 'the UI directory has no index.html' });
                return;
            }
        }

        const ext = extname(file);
        response.statusCode = 200;
        response.setHeader('content-type', TYPES[ext] ?? 'application/octet-stream');
        response.setHeader('content-length', info.size);
        // Hashed bundles never change under a name; the shell must be re-read
        // after an upgrade or it keeps loading the old bundle.
        response.setHeader('cache-control', file.includes(`${sep}_nuxt${sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache');
        createReadStream(file).pipe(response);
    };

    server.on('upgrade', (request: IncomingMessage, stream: Duplex, head: Buffer) => {
        const url = new URL(request.url ?? '/', 'http://localhost');
        if (stripBase(options.base, url.pathname) !== '/ws') {
            stream.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
            return;
        }
        if (!originAllowed(request)) {
            options.log(`refused a WebSocket from origin ${request.headers.origin ?? ''}`);
            stream.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
            return;
        }
        const baud = Number(url.searchParams.get('baud') ?? 115200);
        const remote = String(request.headers['x-forwarded-for'] ?? request.socket.remoteAddress ?? 'unknown');

        sockets.handleUpgrade(request, stream, head, (socket) => {
            const ping = setInterval(() => socket.ping(), options.pingMs ?? DEFAULT_PING_MS);
            socket.on('close', () => clearInterval(ping));
            // A socket error is followed by 'close', which is where teardown runs;
            // unhandled, it would throw out of the event loop.
            socket.on('error', error => options.log(`socket from ${remote}: ${error.message}`));
            options.bridge.accept(adapt(socket), remote, Number.isFinite(baud) && baud > 0 ? baud : 115200)
                .catch((error: unknown) => options.log(`bridge failed: ${String(error)}`));
        });
    });

    return {
        server,
        closeSockets: () => {
            for (const socket of sockets.clients) {
                socket.close(1001, 'server stopping');
            }
        }
    };
}

function adapt (socket: WebSocket): BridgeSocket {
    return {
        get isOpen () {
            return socket.readyState === socket.OPEN;
        },
        sendText: text => socket.send(text),
        sendBytes: bytes => socket.send(bytes, { binary: true }),
        close: (code, reason) => socket.close(code, reason),
        onBytes: (callback) => {
            socket.on('message', (data, isBinary) => {
                if (!isBinary) {
                    return;
                }
                const chunks = Array.isArray(data) ? data : [data];
                for (const chunk of chunks) {
                    callback(chunk instanceof ArrayBuffer ? new Uint8Array(chunk) : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
                }
            });
        },
        onClose: (callback) => {
            socket.on('close', callback);
        }
    };
}
