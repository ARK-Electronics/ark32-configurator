/**
 * The wire between {@link WebSocketTransport} and `ark32-cli serve`'s bridge.
 *
 * Binary frames carry serial bytes, unmodified, in both directions. Text frames
 * carry one JSON {@link BridgeMessage}, server to client only: `open` once the
 * flight controller's port is open, or `error` just before the server closes the
 * socket. The baud rate rides on the URL so the port is open before the first
 * byte arrives.
 */

export type BridgeErrorCode =
    /** Another client holds the bridge. */
    | 'busy'
    /** The claim command (stopping whatever else uses the port) failed. */
    | 'claim'
    /** No device matched the configured path. */
    | 'no-device'
    /** The device exists but would not open. */
    | 'open'
    /** The open port failed or closed under the session. */
    | 'serial'
    /** The upgrade came from a page on another origin. */
    | 'origin';

export type BridgeMessage =
    | { type: 'open', device: string }
    | { type: 'error', code: BridgeErrorCode, message: string };

/** What `GET api/bridge` answers, for the UI and for scripts. */
export interface BridgeStatus {
    /** The pattern the bridge resolves to a device, as configured. */
    device: string
    /** The path it resolves to now, or null when nothing matches. */
    resolved: string | null
    /** Whether a client is connected. */
    connected: boolean
    /** Whether the claim command has run and the release command has not. */
    claimed: boolean
    /** When an unattended claim will be released, in ms since the epoch, or null. */
    releaseAt: number | null
    /** Seconds a claim outlives its last client, as configured. */
    releaseAfterSeconds: number
    /** True when the bridge drives the simulator instead of a device. */
    simulated: boolean
}

export function parseBridgeMessage (text: string): BridgeMessage | null {
    try {
        const value = JSON.parse(text) as { type?: unknown, device?: unknown, code?: unknown, message?: unknown };
        if (value.type === 'open' && typeof value.device === 'string') {
            return { type: 'open', device: value.device };
        }
        if (value.type === 'error' && typeof value.code === 'string' && typeof value.message === 'string') {
            return { type: 'error', code: value.code as BridgeErrorCode, message: value.message };
        }
    } catch {}
    return null;
}

/** `ws://host/ark32-configurator/ws` with the baud rate the transport opens at. */
export function bridgeSocketUrl (url: string, baudRate: number): string {
    const parsed = new URL(url);
    parsed.searchParams.set('baud', String(baudRate));
    return parsed.toString();
}

/**
 * The bridge's HTTP API beside its socket: `ws://host/ark32-configurator/ws` becomes
 * `http://host/ark32-configurator/api/bridge` plus `suffix`.
 */
export function bridgeApiUrl (socketUrl: string, suffix = ''): string {
    const parsed = new URL(socketUrl);
    parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
    parsed.search = '';
    parsed.pathname = parsed.pathname.replace(/\/ws\/?$/, '/') + `api/bridge${suffix}`;
    return parsed.toString();
}
