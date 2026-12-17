/**
 * One WebSocket client at a time, piped to the flight controller's port.
 *
 * A byte pipe and nothing more, like the transports at either end: the session
 * runs in the client, so framing and timeouts never come here. What does come
 * here is everything the client cannot do for itself once it is gone -- the
 * release frame for a session it abandoned, closing the port, and handing the
 * claim to {@link ClaimManager} to keep or give back.
 */

import type { Transport } from 'am32-core/transport';
import type { BridgeErrorCode, BridgeMessage } from 'am32-ws/protocol';
import { ClaimError, type ClaimManager } from './claim';

/** The server side of one WebSocket, whatever library holds it. */
export interface BridgeSocket {
    readonly isOpen: boolean
    sendText(text: string): void
    sendBytes(bytes: Uint8Array): void
    close(code: number, reason: string): void
    onBytes(callback: (bytes: Uint8Array) => void): void
    onClose(callback: () => void): void
}

export class UpstreamError extends Error {
    readonly code: BridgeErrorCode;

    constructor (code: BridgeErrorCode, message: string) {
        super(message);
        this.name = 'UpstreamError';
        this.code = code;
    }
}

export interface Upstream {
    transport: Transport
    /** What was opened, for the client and the log. */
    device: string
}

export interface BridgeOptions {
    claims: ClaimManager
    /** Resolve and open the port. Throws {@link UpstreamError}. */
    openUpstream: (baudRate: number, onError: (error: Error) => void) => Promise<Upstream>
    /** Written to the port before it closes; see `am32-core/fc/release`. */
    releaseFrame: Uint8Array
    releaseSettleMs: number
    sleep: (ms: number) => Promise<void>
    log: (message: string) => void
}

/** WebSocket close codes: 1011 server error, 1013 try again later. */
const CLOSE_ERROR = 1011;
const CLOSE_BUSY = 1013;

interface Client {
    socket: BridgeSocket
    remote: string
    upstream: Upstream | null
    /** The socket has closed; teardown is running or done. */
    closed: boolean
    /** Stops forwarding the port's bytes; the sim's transport outlives a client. */
    unsubscribe: () => void
    /** Writes to the port, in order: each waits for the last to drain. */
    writes: Promise<void>
    ended: Promise<void>
}

export class Bridge {
    private readonly options: BridgeOptions;
    private client: Client | null = null;

    constructor (options: BridgeOptions) {
        this.options = options;
    }

    /** A client's socket is open. False as soon as it closes, while teardown may still run. */
    get connected (): boolean {
        return this.client !== null && !this.client.closed;
    }

    get remote (): string | null {
        return this.client?.remote ?? null;
    }

    /** Resolves once the client is fully torn down, for shutdown. */
    get idle (): Promise<void> {
        return this.client?.ended ?? Promise.resolve();
    }

    async accept (socket: BridgeSocket, remote: string, baudRate: number): Promise<void> {
        if (this.client) {
            refuse(socket, 'busy', `another client (${this.client.remote}) is using the flight controller`, CLOSE_BUSY);
            this.options.log(`refused ${remote}: busy with ${this.client.remote}`);
            return;
        }

        let markEnded: () => void = () => {};
        const client: Client = {
            socket,
            remote,
            upstream: null,
            closed: false,
            unsubscribe: () => {},
            writes: Promise.resolve(),
            ended: new Promise((resolve) => {
                markEnded = resolve;
            })
        };
        this.client = client;

        socket.onClose(() => {
            client.closed = true;
            this.teardown(client).finally(markEnded);
        });
        socket.onBytes((bytes) => {
            const upstream = client.upstream;
            if (!upstream) {
                return;
            }
            client.writes = client.writes
                .then(() => upstream.transport.write(bytes))
                .catch(error => this.options.log(`write to ${upstream.device} failed: ${String(error)}`));
        });

        try {
            await this.options.claims.claim();
        } catch (error) {
            const message = error instanceof ClaimError ? error.message : String(error);
            refuse(socket, 'claim', `could not take the flight controller's port: ${message}`, CLOSE_ERROR);
            return;
        }
        if (client.closed) {
            // The client left while the claim command ran. Teardown has already
            // scheduled a release, but against a claim that did not exist yet, so
            // nothing would ever give this one back.
            this.options.claims.scheduleRelease();
            return;
        }

        let upstream: Upstream;
        try {
            upstream = await this.options.openUpstream(baudRate, (error) => {
                this.options.log(`port failed: ${error.message}`);
                refuse(socket, 'serial', error.message, CLOSE_ERROR);
            });
        } catch (error) {
            const code = error instanceof UpstreamError ? error.code : 'open';
            refuse(socket, code, error instanceof Error ? error.message : String(error), CLOSE_ERROR);
            return;
        }

        if (client.closed) {
            // The client gave up while the port was opening; teardown ran with
            // nothing to close, so close it here.
            await upstream.transport.close().catch(() => {});
            return;
        }

        client.upstream = upstream;
        client.unsubscribe = upstream.transport.onData((chunk) => {
            if (socket.isOpen) {
                socket.sendBytes(chunk);
            }
        });
        send(socket, { type: 'open', device: upstream.device });
        this.options.log(`${remote} connected to ${upstream.device}`);
    }

    private async teardown (client: Client): Promise<void> {
        const upstream = client.upstream;
        client.upstream = null;
        client.unsubscribe();
        if (upstream) {
            await client.writes;
            if (upstream.transport.isOpen) {
                await upstream.transport.write(this.options.releaseFrame).catch(() => {});
                await this.options.sleep(this.options.releaseSettleMs);
            }
            await upstream.transport.close().catch(() => {});
            this.options.log(`${client.remote} disconnected from ${upstream.device}`);
        }
        if (this.client === client) {
            this.client = null;
        }
        this.options.claims.scheduleRelease();
    }
}

function send (socket: BridgeSocket, message: BridgeMessage): void {
    if (socket.isOpen) {
        socket.sendText(JSON.stringify(message));
    }
}

function refuse (socket: BridgeSocket, code: BridgeErrorCode, message: string, closeCode: number): void {
    send(socket, { type: 'error', code, message });
    if (socket.isOpen) {
        socket.close(closeCode, code);
    }
}
