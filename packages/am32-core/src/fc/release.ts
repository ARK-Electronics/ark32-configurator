/**
 * What a bridge sends the flight controller when its host goes away, and what a
 * connect sends to get a flight controller out of whatever 4-way state it is in.
 *
 * A browser can vanish mid-session (a closed tab, a dropped Wi-Fi link), and a
 * session left open strands the flight controller: its ESCs in their bootloaders
 * and its motor outputs off. On ArduPilot it is worse than that. The first valid
 * MSP command locks the port (`AP_BLHeli.cpp` `process_input`), and with the
 * default `SERVO_BLH_TMOUT` of 0 only `cmd_InterfaceExit` unlocks it, so a host
 * that only *connected* leaves MAVLink dead on that port until a reboot. A bridge
 * whose port goes back to a MAVLink router after the session cannot leave that.
 *
 * Zeros, then one 4-way `cmd_InterfaceExit` frame, is safe to send in every state
 * the session could have left behind:
 *
 *  - **ArduPilot, MSP mode:** a `/` while the MSP parser is idle switches it to
 *    4-way, and the exit then unlocks the port and ends serial output.
 *  - **ArduPilot, 4-way:** the ordinary exit.
 *  - **ArduPilot, partway through a 4-way frame:** its parser has no timeout
 *    (`blheli_4way_process_byte`), so it takes every later byte, an exit and any
 *    MSP probe included, as that frame's parameters until the frame is complete.
 *    A stray `/` among the MAVLink bytes it reads in the seconds before MAVLink
 *    parsing resumes leaves it there, which a mavlink-router restarting after a
 *    session does. The zeros finish the frame, which then fails its CRC and is
 *    dropped, and the exit lands on an idle parser.
 *  - **PX4 `esc_4way`:** ignored in MSP mode, the ordinary exit in 4-way. Closing
 *    the port afterwards drops DTR, which ends its session with a reboot.
 *  - **Betaflight:** the ordinary exit in 4-way; its MSP parser discards it.
 *
 * Every firmware above ignores zeros between frames. Sent after a clean
 * disconnect it is a second exit, which they all ignore in MSP mode.
 */

import { FOUR_WAY_COMMANDS, encodeFourWayRequest } from '../framing/fourway';

/**
 * The most a 4-way frame can still be waiting for after its `/`: the command, two
 * address bytes, a length byte (0 means 256), 256 parameters and the CRC.
 */
export const FOUR_WAY_FLUSH_BYTES = 1 + 2 + 1 + 256 + 2;

export function flightControllerReleaseFrame (): Uint8Array {
    const exit = encodeFourWayRequest(FOUR_WAY_COMMANDS.cmd_InterfaceExit);
    const frame = new Uint8Array(FOUR_WAY_FLUSH_BYTES + exit.length);
    frame.set(exit, FOUR_WAY_FLUSH_BYTES);
    return frame;
}

/**
 * How long to leave the port open after the frame: the exit's reply, then
 * ArduPilot's `serial_end()`, all within a couple of 115200-baud frame times.
 */
export const RELEASE_SETTLE_MS = 200;
