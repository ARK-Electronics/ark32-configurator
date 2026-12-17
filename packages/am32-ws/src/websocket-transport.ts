import type { Transport } from 'am32-core/transport';
import { bridgeSocketUrl, parseBridgeMessage, type BridgeErrorCode } from './protocol';

/**
 * The part of the WHATWG `WebSocket` this transport touches. The browser's and
 * the `ws` package's both have it; neither is assignable to it as declared,
 * because their handler types name their own event classes, so the factory
 * casts.
 */
export interface WebSocketLike {
    binaryType: string
    readonly readyState: number
    send(data: Uint8Array): void
    close(code?: number, reason?: string): void
    onopen: ((event: unknown) => void) | null
    onmessage: ((event: { data: unknown }) => void) | null
    onclose: ((event: { code: number, reason: string }) => void) | null
    onerror: ((event: unknown) => void) | null
}

export interface WebSocketTransportOptions {
    /** `ws://host/ark32-configurator/ws`. The baud rate is added at {@link WebSocketTransport.open}. */
    url: string
    /** Builds the socket: `url => new WebSocket(url)` in a browser, the `ws` package in Node. */
    createSocket: (url: string) => WebSocketLike
    /** Called once when an open connection fails or the bridge drops it. */
    onError?: (error: Error) => void
    log?: (message: string) => void
}

/** A bridge refusal or failure, with the bridge's reason code. */
export class BridgeError extends Error {
    readonly code: BridgeErrorCode | 'closed';

    constructor (code: BridgeErrorCode | 'closed', message: string) {
        super(message);
        this.name = 'BridgeError';
        this.code = code;
    }
}

const SOCKET_OPEN = 1;

const toBytes = (data: unknown): Uint8Array | null => {
    if (data instanceof ArrayBuffer) {
        return new Uint8Array(data);
    }
    if (ArrayBuffer.isView(data)) {
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    return null;
};

/**
 * A flight controller's serial port on another machine, through `ark32-cli serve`.
 *
 * Moves bytes and nothing else, like every transport: the bridge on the far side
 * is a byte pipe too, so framing, timeouts and retries stay in the link layer and
 * the session above cannot tell this from a local port.
 */
export class WebSocketTransport implements Transport {
    private readonly url: string;
    private readonly createSocket: (url: string) => WebSocketLike;
    private readonly onError: (error: Error) => void;
    private readonly log: (message: string) => void;
    private readonly listeners = new Set<(chunk: Uint8Array) => void>();

    private socket: WebSocketLike | null = null;
    private open_ = false;
    private closing = false;
    private closed: Promise<void> = Promise.resolve();

    constructor (options: WebSocketTransportOptions) {
        this.url = options.url;
        this.createSocket = options.createSocket;
        this.onError = options.onError ?? (() => {});
        this.log = options.log ?? (() => {});
    }

    get isOpen (): boolean {
        return this.open_;
    }

    open (opts: { baudRate: number }): Promise<void> {
        if (this.open_) {
            return Promise.resolve();
        }

        const socket = this.createSocket(bridgeSocketUrl(this.url, opts.baudRate));
        socket.binaryType = 'arraybuffer';
        this.socket = socket;
        this.closing = false;

        let markClosed: () => void = () => {};
        this.closed = new Promise((resolve) => {
            markClosed = resolve;
        });

        return new Promise<void>((resolve, reject) => {
            let settled = false;
            let refusal: BridgeError | null = null;

            const fail = (error: Error) => {
                if (!settled) {
                    settled = true;
                    reject(error);
                } else if (this.open_ && !this.closing) {
                    this.onError(error);
                }
                this.open_ = false;
            };

            socket.onmessage = (event) => {
                if (typeof event.data === 'string') {
                    const message = parseBridgeMessage(event.data);
                    if (message?.type === 'open') {
                        this.log(`bridge opened ${message.device}`);
                        this.open_ = true;
                        settled = true;
                        resolve();
                    } else if (message?.type === 'error') {
                        refusal = new BridgeError(message.code, message.message);
                        fail(refusal);
                    }
                    return;
                }

                const bytes = toBytes(event.data);
                if (bytes && this.open_) {
                    for (const listener of this.listeners) {
                        listener(bytes);
                    }
                }
            };

            socket.onclose = (event) => {
                this.socket = null;
                markClosed();
                if (refusal) {
                    return;
                }
                const why = event.reason ? `: ${event.reason}` : '';
                fail(new BridgeError('closed', `the bridge closed the connection (${event.code}${why})`));
            };

            // A socket error is always followed by a close event, which carries
            // the code and is the one place a failure is reported.
            socket.onerror = () => {};
        });
    }

    async close (): Promise<void> {
        const socket = this.socket;
        this.open_ = false;
        if (!socket) {
            return;
        }
        this.closing = true;
        socket.close(1000, 'closed by the host');
        await this.closed;
    }

    write (data: Uint8Array): Promise<void> {
        const socket = this.socket;
        if (!this.open_ || !socket || socket.readyState !== SOCKET_OPEN) {
            return Promise.reject(new Error('the bridge connection is not open'));
        }
        socket.send(data);
        return Promise.resolve();
    }

    onData (cb: (chunk: Uint8Array) => void): () => void {
        this.listeners.add(cb);
        return () => {
            this.listeners.delete(cb);
        };
    }
}
