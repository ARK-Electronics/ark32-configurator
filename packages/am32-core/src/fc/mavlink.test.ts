import { describe, expect, it } from 'vitest';
import { VirtualClock } from '../clock';
import type { Transport } from '../transport';
import { encodeParamSetInt32, encodeRebootCommand, findHeartbeat, parseMavlink, setUpPx4UsbForPassthrough } from './mavlink';

// Reference frames from pymavlink 2.4 (common dialect, MAVLink 2).
const PX4_HEARTBEAT = Uint8Array.from([0xFD, 0x09, 0x00, 0x00, 0x07, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0x0C, 0x51, 0x03, 0x03, 0x5D, 0x4A]);
const PARAM_VALUE_SYS_USB_AUTO_1 = Uint8Array.from([0xFD, 0x19, 0x00, 0x00, 0x08, 0x01, 0x01, 0x16, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x84, 0x03, 0x00, 0x02, 0x53, 0x59, 0x53, 0x5F, 0x55, 0x53, 0x42, 0x5F, 0x41, 0x55, 0x54, 0x4F, 0x00, 0x00, 0x00, 0x00, 0x06, 0xDF, 0x02]);
const COMMAND_ACK_REBOOT_ACCEPTED = Uint8Array.from([0xFD, 0x01, 0x00, 0x00, 0x09, 0x01, 0x01, 0x4D, 0x00, 0x00, 0xF6, 0x36, 0x7B]);
const PARAM_SET_SYS_USB_AUTO_1 = Uint8Array.from([0xFD, 0x17, 0x00, 0x00, 0x00, 0xFF, 0xBE, 0x17, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x01, 0x53, 0x59, 0x53, 0x5F, 0x55, 0x53, 0x42, 0x5F, 0x41, 0x55, 0x54, 0x4F, 0x00, 0x00, 0x00, 0x00, 0x06, 0x91, 0x7F]);
const COMMAND_LONG_REBOOT = Uint8Array.from([0xFD, 0x20, 0x00, 0x00, 0x01, 0xFF, 0xBE, 0x4C, 0x00, 0x00, 0x00, 0x00, 0x80, 0x3F, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xF6, 0x00, 0x01, 0x01, 0xE0, 0x82]);
const GCS_HEARTBEAT = Uint8Array.from([0xFD, 0x09, 0x00, 0x00, 0x03, 0xFF, 0xBE, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x06, 0x08, 0x00, 0x00, 0x03, 0x7D, 0xB1]);

const PX4 = { system: 1, component: 1, autopilot: 12 };

describe('MAVLink framing', () => {
    it('encodes the PARAM_SET and reboot frames pymavlink does', () => {
        expect(Array.from(encodeParamSetInt32(PX4, 'SYS_USB_AUTO', 1, 0))).toEqual(Array.from(PARAM_SET_SYS_USB_AUTO_1));
        expect(Array.from(encodeRebootCommand(PX4, 1))).toEqual(Array.from(COMMAND_LONG_REBOOT));
    });

    it('finds an autopilot heartbeat among other bytes and skips a ground station\'s', () => {
        const noise = Uint8Array.from([0x24, 0x4D, 0x3C, 0xFD, 0x09, 0x13]);
        const stream = Uint8Array.from([...noise, ...GCS_HEARTBEAT, ...noise, ...PX4_HEARTBEAT]);
        expect(findHeartbeat(stream)).toEqual(PX4);
        expect(findHeartbeat(GCS_HEARTBEAT)).toBeNull();
    });

    it('drops a frame whose checksum does not hold', () => {
        const bad = PX4_HEARTBEAT.slice();
        bad[15] = 3;
        expect(parseMavlink(bad)).toEqual([]);
    });
});

/** A PX4 USB port: a heartbeat a second, and answers to PARAM_SET and the reboot command. */
class Px4Port implements Transport {
    isOpen = true;
    readonly writes: Uint8Array[] = [];
    rebootResult = 0;
    private readonly listeners = new Set<(chunk: Uint8Array) => void>();

    constructor (private readonly clock: VirtualClock) {
        const beat = () => {
            this.emit(PX4_HEARTBEAT);
            this.clock.setTimeout(beat, 1000);
        };
        this.clock.setTimeout(beat, 200);
    }

    open (): Promise<void> { return Promise.resolve(); }
    close (): Promise<void> { return Promise.resolve(); }
    onData (cb: (chunk: Uint8Array) => void): () => void {
        this.listeners.add(cb);
        return () => { this.listeners.delete(cb); };
    }

    write (data: Uint8Array): Promise<void> {
        this.writes.push(data.slice());
        const messageId = data[7];
        if (messageId === 23) {
            this.clock.setTimeout(() => this.emit(PARAM_VALUE_SYS_USB_AUTO_1), 20);
        } else if (messageId === 76) {
            const ack = COMMAND_ACK_REBOOT_ACCEPTED.slice();
            if (this.rebootResult !== 0) {
                // A MAVLink 2 sender truncates a zero result; a non-zero one makes the payload 3 bytes.
                this.clock.setTimeout(() => this.emit(rebootAck(this.rebootResult)), 20);
            } else {
                this.clock.setTimeout(() => this.emit(ack), 20);
            }
        }
        return Promise.resolve();
    }

    private emit (bytes: Uint8Array) {
        for (const listener of [...this.listeners]) {
            listener(bytes);
        }
    }
}

/** COMMAND_ACK for the reboot with `result`, framed the way PX4 would send it. */
function rebootAck (result: number): Uint8Array {
    const frames = parseMavlink(COMMAND_ACK_REBOOT_ACCEPTED);
    expect(frames).toHaveLength(1);
    const body = Uint8Array.from([0xF6, 0x00, result]);
    const header = [0xFD, body.length, 0x00, 0x00, 0x0A, 0x01, 0x01, 0x4D, 0x00, 0x00];
    let crc = 0xFFFF;
    const add = (b: number) => {
        let t = b ^ (crc & 0xFF);
        t = (t ^ (t << 4)) & 0xFF;
        crc = ((crc >> 8) ^ (t << 8) ^ (t << 3) ^ (t >> 4)) & 0xFFFF;
    };
    [...header.slice(1), ...body].forEach(add);
    add(143);
    return Uint8Array.from([...header, ...body, crc & 0xFF, crc >> 8]);
}

async function settle<T> (clock: VirtualClock, work: Promise<T>): Promise<T> {
    const status = { done: false };
    const tracked = work.finally(() => { status.done = true; });
    tracked.catch(() => {});
    for (let i = 0; i < 400 && !status.done; i++) {
        await clock.advance(50);
    }
    return tracked;
}

describe('setUpPx4UsbForPassthrough', () => {
    it('sets SYS_USB_AUTO=1, waits for its echo and the autosave, then reboots', async () => {
        const clock = new VirtualClock();
        const port = new Px4Port(clock);

        await settle(clock, setUpPx4UsbForPassthrough(port, { clock }));

        expect(port.writes.map(frame => frame[7])).toEqual([23, 76]);
        expect(parseMavlink(port.writes[0]!)[0]?.payload.subarray(6, 18)).toEqual(Uint8Array.from('SYS_USB_AUTO', c => c.charCodeAt(0)));
    });

    it('fails when the board will not reboot, as an armed one will not', async () => {
        const clock = new VirtualClock();
        const port = new Px4Port(clock);
        port.rebootResult = 1;

        await expect(settle(clock, setUpPx4UsbForPassthrough(port, { clock }))).rejects.toThrow(/refused to reboot/);
        expect(port.writes.filter(frame => frame[7] === 76)).toHaveLength(5);
    });
});
