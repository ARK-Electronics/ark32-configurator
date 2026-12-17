/**
 * Where the app's own API lives, which is not always `/api/`.
 *
 * The hosted site serves the app at `/`. A companion computer serves it under a
 * prefix (`/ark32-configurator/` behind ARK-OS's nginx), where `/api/` is the device's own
 * API. `$fetch` and `useFetch` already follow the base URL; a raw `fetch()` and
 * the `/api/...` URLs the catalog hands back do not, so they go through here.
 */

let base = '/';

/** Set once, from the runtime config, before anything fetches. */
export function setApiBase (baseURL: string): void {
    base = baseURL.endsWith('/') ? baseURL : `${baseURL}/`;
}

/** `/api/x` becomes `/ark32-configurator/api/x` on a device; anything else is left alone. */
export function apiPath (path: string): string {
    return path.startsWith('/api/') ? `${base}${path.slice(1)}` : path;
}

/** The bridge's WebSocket, beside the API: `ws://pi6x.local/ark32-configurator/ws`. */
export function bridgeSocketUrl (): string {
    const url = new URL(`${base}ws`, window.location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return url.toString();
}
