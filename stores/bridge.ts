import { defineStore, acceptHMRUpdate } from 'pinia';
import type { BridgeStatus } from 'am32-ws/protocol';
import { apiPath } from '~/utils/api-path';

/**
 * The app served by `ark32-cli serve` on a companion computer, with the flight
 * controller on that computer's USB rather than this one's.
 *
 * Decided by the build (`ARK32_DEVICE_BUILD=1`), not by sniffing for Web Serial:
 * a device's page loaded over `http://localhost` is a secure context and has Web
 * Serial, and would otherwise offer the viewer's own ports.
 */
export const useBridgeStore = defineStore('bridge', () => {
    const enabled = useRuntimeConfig().public.deviceBridge === true;
    const status = ref<BridgeStatus | null>(null);
    /** The last status request failed: the service is down or the device is gone. */
    const unreachable = ref(false);

    async function refresh (): Promise<void> {
        if (!enabled) {
            return;
        }
        try {
            const response = await fetch(apiPath('/api/bridge'), { cache: 'no-store', signal: AbortSignal.timeout(5000) });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            status.value = await response.json() as BridgeStatus;
            unreachable.value = false;
        } catch {
            unreachable.value = true;
        }
    }

    /** Give the port back to the device's other users (its MAVLink router) now. */
    async function release (): Promise<void> {
        if (!enabled) {
            return;
        }
        await fetch(apiPath('/api/bridge/release'), { method: 'POST', signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
        await refresh();
    }

    return { enabled, status, unreachable, refresh, release };
});

if (import.meta.hot) {
    import.meta.hot.accept(acceptHMRUpdate(useBridgeStore, import.meta.hot));
}
