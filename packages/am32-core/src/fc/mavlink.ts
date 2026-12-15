/**
 * Just enough MAVLink to free a PX4 flight controller's USB port for MSP.
 *
 * PX4 starts the ESC configuration server (`esc_4way`) on USB only when
 * `SYS_USB_AUTO` is 1 and the first thing the host sends is MSP; with its
 * default of 2, or once anything has spoken MAVLink on the port since power-up,
 * the port stays MAVLink until USB power drops (`cdcacm_autostart`), and MSP
 * gets no answer. PX4's own `Tools/esc_4way.py` frees it by setting
 * `SYS_USB_AUTO=1` over MAVLink and rebooting, and {@link setUpPx4UsbForPassthrough}
 * does the same. MAVLink 2 out; MAVLink 1 and 2 in.
 */

import type { Clock } from '../clock';
import type { Transport } from '../transport';

export const MAV_AUTOPILOT_PX4 = 12;
export const MAV_AUTOPILOT_ARDUPILOTMEGA = 3;

const MAVLINK2_STX = 0xFD;
const MAVLINK1_STX = 0xFE;
const MSG_HEARTBEAT = 0;
const MSG_PARAM_VALUE = 22;
const MSG_PARAM_SET = 23;
const MSG_COMMAND_LONG = 76;
const MSG_COMMAND_ACK = 77;
/** `CRC_EXTRA` per message, from the generated MAVLink headers. */
const CRC_EXTRA: Record<number, number> = {
    [MSG_HEARTBEAT]: 50,
    [MSG_PARAM_VALUE]: 220,
    [MSG_PARAM_SET]: 168,
    [MSG_COMMAND_LONG]: 152,
    [MSG_COMMAND_ACK]: 143
};
/** Wire payload lengths; MAVLink 2 senders may drop trailing zero bytes. */
const PAYLOAD_BYTES: Record<number, number> = {
    [MSG_HEARTBEAT]: 9,
    [MSG_PARAM_VALUE]: 25,
    [MSG_PARAM_SET]: 23,
    [MSG_COMMAND_LONG]: 33,
    [MSG_COMMAND_ACK]: 3
};
const MAV_PARAM_TYPE_INT32 = 6;
const MAV_TYPE_GCS = 6;
const MAV_AUTOPILOT_INVALID = 8;
const MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN = 246;
const MAV_RESULT_ACCEPTED = 0;
/** This configurator's identity on the link: a ground station's system id, its own component. */
const OUR_SYSTEM = 255;
const OUR_COMPONENT = 190;

export interface MavlinkFrame {
    messageId: number;
    system: number;
    component: number;
    /** Padded to the message's full length. */
    payload: Uint8Array;
}

export interface MavlinkHeartbeat {
    system: number;
    component: number;
    autopilot: number;
}

function crcAccumulate (crc: number, byte: number): number {
    let tmp = byte ^ (crc & 0xFF);
    tmp = (tmp ^ (tmp << 4)) & 0xFF;
    return ((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xFFFF;
}

function crc (bytes: Uint8Array, extra: number): number {
    let value = 0xFFFF;
    for (const byte of bytes) {
        value = crcAccumulate(value, byte);
    }
    return crcAccumulate(value, extra);
}

let sequence = 0;

/** A MAVLink 2 frame from this configurator, trailing zero payload bytes dropped as the spec allows. */
export function encodeMavlink2 (messageId: number, fullPayload: Uint8Array, seq = sequence++): Uint8Array {
    let length = fullPayload.length;
    while (length > 1 && fullPayload[length - 1] === 0) {
        length--;
    }
    const payload = fullPayload.subarray(0, length);
    const frame = new Uint8Array(10 + length + 2);
    frame.set([MAVLINK2_STX, length, 0, 0, seq & 0xFF, OUR_SYSTEM, OUR_COMPONENT,
        messageId & 0xFF, (messageId >> 8) & 0xFF, (messageId >> 16) & 0xFF]);
    frame.set(payload, 10);
    const check = crc(frame.subarray(1, 10 + length), CRC_EXTRA[messageId] ?? 0);
    frame[10 + length] = check & 0xFF;
    frame[11 + length] = check >> 8;
    return frame;
}

/** Every frame of a known message in `bytes` whose checksum holds. */
export function parseMavlink (bytes: Uint8Array): MavlinkFrame[] {
    const frames: MavlinkFrame[] = [];
    for (let i = 0; i < bytes.length; i++) {
        const v2 = bytes[i] === MAVLINK2_STX;
        if (!v2 && bytes[i] !== MAVLINK1_STX) {
            continue;
        }
        const header = v2 ? 10 : 6;
        const length = bytes[i + 1];
        if (length === undefined || i + header + length + 2 > bytes.length) {
            continue;
        }
        const messageId = v2
            ? (bytes[i + 7] ?? 0) | ((bytes[i + 8] ?? 0) << 8) | ((bytes[i + 9] ?? 0) << 16)
            : (bytes[i + 5] ?? 0);
        const extra = CRC_EXTRA[messageId];
        if (extra === undefined || (v2 && (bytes[i + 2] ?? 0) !== 0)) {
            continue;
        }
        const check = crc(bytes.subarray(i + 1, i + header + length), extra);
        const sent = (bytes[i + header + length] ?? 0) | ((bytes[i + header + length + 1] ?? 0) << 8);
        if (check !== sent) {
            continue;
        }
        const payload = new Uint8Array(Math.max(length, PAYLOAD_BYTES[messageId] ?? length));
        payload.set(bytes.subarray(i + header, i + header + length));
        frames.push({
            messageId,
            system: bytes[i + (v2 ? 5 : 3)] ?? 0,
            component: bytes[i + (v2 ? 6 : 4)] ?? 0,
            payload
        });
        i += header + length + 1;
    }
    return frames;
}

/** The first autopilot heartbeat in `bytes`, if any. */
export function findHeartbeat (bytes: Uint8Array): MavlinkHeartbeat | null {
    const frame = parseMavlink(bytes).find(f => f.messageId === MSG_HEARTBEAT && f.payload[5] !== 8);
    return frame ? { system: frame.system, component: frame.component, autopilot: frame.payload[5] ?? 0 } : null;
}

export function encodeParamSetInt32 (target: MavlinkHeartbeat, name: string, value: number, seq?: number): Uint8Array {
    const payload = new Uint8Array(PAYLOAD_BYTES[MSG_PARAM_SET]!);
    new DataView(payload.buffer).setInt32(0, value, true);
    payload[4] = target.system;
    payload[5] = target.component;
    payload.set(Array.from(name, c => c.charCodeAt(0)), 6);
    payload[22] = MAV_PARAM_TYPE_INT32;
    return encodeMavlink2(MSG_PARAM_SET, payload, seq);
}

export function encodeRebootCommand (target: MavlinkHeartbeat, seq?: number): Uint8Array {
    const payload = new Uint8Array(PAYLOAD_BYTES[MSG_COMMAND_LONG]!);
    const view = new DataView(payload.buffer);
    view.setFloat32(0, 1, true);
    view.setUint16(28, MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN, true);
    payload[30] = target.system;
    payload[31] = target.component;
    return encodeMavlink2(MSG_COMMAND_LONG, payload, seq);
}

/** A ground station's heartbeat, which is what makes PX4's USB sniffer start MAVLink. */
export function encodeGcsHeartbeat (seq?: number): Uint8Array {
    const payload = new Uint8Array(PAYLOAD_BYTES[MSG_HEARTBEAT]!);
    payload[4] = MAV_TYPE_GCS;
    payload[5] = MAV_AUTOPILOT_INVALID;
    payload[8] = 3;
    return encodeMavlink2(MSG_HEARTBEAT, payload, seq);
}

function paramValue (frame: MavlinkFrame, name: string): number | null {
    if (frame.messageId !== MSG_PARAM_VALUE) {
        return null;
    }
    const id = String.fromCharCode(...frame.payload.subarray(8, 24)).replace(/\0.*$/s, '');
    return id === name ? new DataView(frame.payload.buffer).getInt32(0, true) : null;
}

export interface Px4SetupOptions {
    clock: Clock;
    log?: (message: string) => void;
}

/**
 * Set `SYS_USB_AUTO=1` on the PX4 board on `transport` and reboot it, as PX4's
 * `Tools/esc_4way.py` does: wait for its heartbeat, set the parameter and wait
 * for its echo, give the parameter autosave 3 s, then reboot. The port drops
 * with the reboot and comes back in about 7 s, listening for its first program.
 * The parameter stays set. Throws if any step goes unanswered; a board that is
 * armed refuses the reboot.
 */
export async function setUpPx4UsbForPassthrough (transport: Transport, options: Px4SetupOptions): Promise<void> {
    const { clock } = options;
    const log = options.log ?? (() => {});
    let received = new Uint8Array(0);
    const unsubscribe = transport.onData((chunk) => {
        const next = new Uint8Array(received.length + chunk.length);
        next.set(received);
        next.set(chunk, received.length);
        received = next.length > 8192 ? next.slice(next.length - 8192) : next;
    });
    const waitFor = async <T>(what: () => T | null, ms: number): Promise<T | null> => {
        const deadline = clock.now() + ms;
        while (clock.now() < deadline) {
            const found = what();
            if (found !== null) {
                return found;
            }
            await clock.sleep(50);
        }
        return what();
    };
    try {
        const heartbeat = await waitFor(() => findHeartbeat(received), 3000);
        if (!heartbeat) {
            throw new Error('no MAVLink heartbeat from the flight controller');
        }
        if (heartbeat.autopilot !== MAV_AUTOPILOT_PX4) {
            throw new Error(`the flight controller is not PX4 (MAVLink autopilot ${heartbeat.autopilot})`);
        }
        const target = { ...heartbeat, component: 1 };

        log('setting SYS_USB_AUTO=1 (stays set)');
        let echoed: number | null = null;
        for (let attempt = 0; attempt < 3 && echoed === null; attempt++) {
            received = new Uint8Array(0);
            await transport.write(encodeParamSetInt32(target, 'SYS_USB_AUTO', 1));
            echoed = await waitFor(() => parseMavlink(received).map(f => paramValue(f, 'SYS_USB_AUTO')).find(v => v !== null) ?? null, 1000);
        }
        if (echoed !== 1) {
            throw new Error(echoed === null ? 'SYS_USB_AUTO was not acknowledged' : `SYS_USB_AUTO reads back ${echoed}`);
        }
        await clock.sleep(3000);

        log('rebooting the flight controller');
        for (let attempt = 0; attempt < 5; attempt++) {
            received = new Uint8Array(0);
            await transport.write(encodeRebootCommand(target));
            const result = await waitFor(() => {
                const ack = parseMavlink(received).find(f => f.messageId === MSG_COMMAND_ACK &&
                    ((f.payload[0] ?? 0) | ((f.payload[1] ?? 0) << 8)) === MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN);
                return ack ? (ack.payload[2] ?? 0) : null;
            }, 1000);
            if (result === MAV_RESULT_ACCEPTED) {
                return;
            }
            // Commander can refuse it briefly, e.g. just after boot; an armed board refuses it outright.
            await clock.sleep(1000);
        }
        throw new Error('the flight controller refused to reboot (is it armed?)');
    } finally {
        unsubscribe();
    }
}

export interface UsbHandbackOptions {
    clock: Clock;
    log?: (message: string) => void;
    /** How long to wait for the flight controller's first heartbeat. */
    timeoutMs: number;
}

export interface UsbHandback {
    /** The MAVLink autopilot that answered. */
    autopilot: number;
    /** True when a PX4 board's `SYS_USB_AUTO` was set back to 2. */
    restored: boolean;
}

/**
 * Leave the flight controller talking MAVLink on its USB port for whatever owns
 * the port next, as a companion's MAVLink router does.
 *
 * {@link setUpPx4UsbForPassthrough} leaves a PX4 board on `SYS_USB_AUTO=1`, where
 * it picks its USB protocol from the first bytes it hears after each boot. A
 * router that only forwards, behind services that only answer, then never hears
 * from it. So: send a ground station's heartbeat until the flight controller's
 * own arrives (which also starts MAVLink on a sniffing PX4), and on PX4 set
 * `SYS_USB_AUTO` back to 2, MAVLink always. Other autopilots need only the
 * heartbeat exchange. Throws when nothing answers within `timeoutMs` or PX4 does
 * not echo the parameter.
 */
export async function handBackUsbMavlink (transport: Transport, options: UsbHandbackOptions): Promise<UsbHandback> {
    const { clock } = options;
    const log = options.log ?? (() => {});
    let received = new Uint8Array(0);
    const unsubscribe = transport.onData((chunk) => {
        const next = new Uint8Array(received.length + chunk.length);
        next.set(received);
        next.set(chunk, received.length);
        received = next.length > 8192 ? next.slice(next.length - 8192) : next;
    });
    const waitFor = async <T>(what: () => T | null, ms: number): Promise<T | null> => {
        const deadline = clock.now() + ms;
        while (clock.now() < deadline) {
            const found = what();
            if (found !== null) {
                return found;
            }
            await clock.sleep(50);
        }
        return what();
    };
    try {
        const deadline = clock.now() + options.timeoutMs;
        let heartbeat: MavlinkHeartbeat | null = null;
        while (heartbeat === null && clock.now() < deadline) {
            await transport.write(encodeGcsHeartbeat());
            heartbeat = await waitFor(() => findHeartbeat(received), Math.min(500, Math.max(0, deadline - clock.now())));
        }
        if (!heartbeat) {
            throw new Error(`no MAVLink heartbeat from the flight controller in ${Math.round(options.timeoutMs / 1000)} s`);
        }
        if (heartbeat.autopilot !== MAV_AUTOPILOT_PX4) {
            log(`MAVLink autopilot ${heartbeat.autopilot} is talking MAVLink`);
            return { autopilot: heartbeat.autopilot, restored: false };
        }

        const target = { ...heartbeat, component: 1 };
        let echoed: number | null = null;
        for (let attempt = 0; attempt < 3 && echoed === null; attempt++) {
            received = new Uint8Array(0);
            await transport.write(encodeParamSetInt32(target, 'SYS_USB_AUTO', 2));
            echoed = await waitFor(() => parseMavlink(received).map(f => paramValue(f, 'SYS_USB_AUTO')).find(v => v !== null) ?? null, 1000);
        }
        if (echoed !== 2) {
            throw new Error(echoed === null ? 'PX4 did not acknowledge SYS_USB_AUTO=2' : `SYS_USB_AUTO reads back ${echoed}`);
        }
        log('PX4 is talking MAVLink, and SYS_USB_AUTO is back to 2');
        return { autopilot: heartbeat.autopilot, restored: true };
    } finally {
        unsubscribe();
    }
}
