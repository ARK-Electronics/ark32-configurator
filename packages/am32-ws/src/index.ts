/**
 * am32-ws -- a flight controller on another machine, through `ark32-cli serve`.
 *
 * The browser uses it when the configurator is served from a companion computer
 * whose USB holds the flight controller; the CLI uses it for `-p ws://...`. Both
 * construct the socket themselves, so the package touches neither the DOM nor Node.
 */

export { BridgeError, WebSocketTransport } from './websocket-transport';
export type { WebSocketLike, WebSocketTransportOptions } from './websocket-transport';
export { bridgeApiUrl, bridgeSocketUrl, parseBridgeMessage } from './protocol';
export type { BridgeErrorCode, BridgeMessage, BridgeStatus } from './protocol';
