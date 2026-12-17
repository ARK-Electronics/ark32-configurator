import { describe, expect, it, vi } from 'vitest';
import { BridgeError, WebSocketTransport, type WebSocketLike } from './websocket-transport';
import { bridgeApiUrl, bridgeSocketUrl } from './protocol';

/** A socket the test plays the server side of. */
class FakeSocket implements WebSocketLike {
    binaryType = 'blob';
    readyState = 0;
    sent: Uint8Array[] = [];
    closedWith: { code?: number, reason?: string } | null = null;
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: ((event: { code: number, reason: string }) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;

    readonly url: string;

    constructor (url: string) {
        this.url = url;
    }

    send (data: Uint8Array): void {
        this.sent.push(data.slice());
    }

    close (code?: number, reason?: string): void {
        this.closedWith = { code, reason };
        this.serverClose(code ?? 1000, reason ?? '');
    }

    // ---- the server's side ----
    accept (device = '/dev/ttyACM0'): void {
        this.readyState = 1;
        this.onopen?.({});
        this.onmessage?.({ data: JSON.stringify({ type: 'open', device }) });
    }

    refuse (code: string, message: string): void {
        this.readyState = 1;
        this.onmessage?.({ data: JSON.stringify({ type: 'error', code, message }) });
        this.serverClose(1011, code);
    }

    bytes (...values: number[]): void {
        this.onmessage?.({ data: new Uint8Array(values).buffer });
    }

    serverClose (code: number, reason: string): void {
        if (this.readyState === 3) {
            return;
        }
        this.readyState = 3;
        this.onclose?.({ code, reason });
    }
}

function rig () {
    const sockets: FakeSocket[] = [];
    const onError = vi.fn();
    const transport = new WebSocketTransport({
        url: 'ws://pi6x.local/ark32-configurator/ws',
        createSocket: (url) => {
            const socket = new FakeSocket(url);
            sockets.push(socket);
            return socket;
        },
        onError
    });
    return { transport, sockets, onError, socket: () => sockets[sockets.length - 1] as FakeSocket };
}

describe('WebSocketTransport', () => {
    it('opens once the bridge reports the port open, with the baud rate on the URL', async () => {
        const { transport, socket } = rig();
        const opening = transport.open({ baudRate: 115200 });
        expect(socket().url).toBe('ws://pi6x.local/ark32-configurator/ws?baud=115200');
        expect(socket().binaryType).toBe('arraybuffer');
        expect(transport.isOpen).toBe(false);

        socket().accept();
        await opening;
        expect(transport.isOpen).toBe(true);
    });

    it('rejects with the bridge\'s reason when it refuses', async () => {
        const { transport, socket } = rig();
        const opening = transport.open({ baudRate: 115200 });
        socket().refuse('busy', 'another client (10.0.0.2) is using the flight controller');

        const error = await opening.catch((e: unknown) => e);
        expect(error).toBeInstanceOf(BridgeError);
        expect((error as BridgeError).code).toBe('busy');
        expect((error as BridgeError).message).toContain('10.0.0.2');
        expect(transport.isOpen).toBe(false);
    });

    it('rejects when the socket closes before the port opens', async () => {
        const { transport, socket } = rig();
        const opening = transport.open({ baudRate: 115200 });
        socket().serverClose(1006, '');

        await expect(opening).rejects.toMatchObject({ code: 'closed' });
    });

    it('moves bytes both ways, and only binary frames count as data', async () => {
        const { transport, socket } = rig();
        const received: number[][] = [];
        transport.onData(chunk => received.push([...chunk]));
        const opening = transport.open({ baudRate: 115200 });
        socket().accept();
        await opening;

        socket().bytes(0x24, 0x4D, 0x3E);
        await transport.write(new Uint8Array([1, 2, 3]));

        expect(received).toEqual([[0x24, 0x4D, 0x3E]]);
        expect(socket().sent.map(b => [...b])).toEqual([[1, 2, 3]]);
    });

    it('reports a dropped connection once, through onError', async () => {
        const { transport, socket, onError } = rig();
        const opening = transport.open({ baudRate: 115200 });
        socket().accept();
        await opening;

        socket().refuse('serial', 'serial port /dev/ttyACM0 closed unexpectedly');

        expect(onError).toHaveBeenCalledTimes(1);
        expect(onError.mock.calls[0]?.[0]).toMatchObject({ code: 'serial' });
        expect(transport.isOpen).toBe(false);
        await expect(transport.write(new Uint8Array([1]))).rejects.toThrow('not open');
    });

    it('does not report its own close as an error, and can open again', async () => {
        const { transport, socket, onError, sockets } = rig();
        let opening = transport.open({ baudRate: 115200 });
        socket().accept();
        await opening;

        await transport.close();
        expect(sockets[0]?.closedWith?.code).toBe(1000);
        expect(onError).not.toHaveBeenCalled();
        expect(transport.isOpen).toBe(false);

        opening = transport.open({ baudRate: 115200 });
        socket().accept();
        await opening;
        expect(sockets).toHaveLength(2);
        expect(transport.isOpen).toBe(true);
    });
});

describe('bridge URLs', () => {
    it('puts the baud rate on the socket URL', () => {
        expect(bridgeSocketUrl('ws://h/ark32-configurator/ws', 57600)).toBe('ws://h/ark32-configurator/ws?baud=57600');
    });

    it('finds the API beside the socket', () => {
        expect(bridgeApiUrl('ws://pi6x.local/ark32-configurator/ws?baud=115200', '/release')).toBe('http://pi6x.local/ark32-configurator/api/bridge/release');
        expect(bridgeApiUrl('wss://h:8443/ws')).toBe('https://h:8443/api/bridge');
    });
});
