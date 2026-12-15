/**
 * What a bridge sends the flight controller when its host goes away.
 *
 * A browser can vanish mid-session (a closed tab, a dropped Wi-Fi link), and a
 * session left open strands the flight controller: its ESCs in their bootloaders
 * and its motor outputs off. On ArduPilot it is worse than that. The first valid
 * MSP command locks the port (`AP_BLHeli.cpp` `process_input`), and with the
 * default `SERVO_BLH_TMOUT` of 0 only `cmd_InterfaceExit` unlocks it, so a host
 * that only *connected* leaves MAVLink dead on that port until a reboot. A bridge
 * whose port goes back to a MAVLink router after the session cannot leave that.
 *
 * One 4-way `cmd_InterfaceExit` frame is safe to send in every state the session
 * could have left behind:
 *
 *  - **ArduPilot, MSP mode:** a `/` while the MSP parser is idle switches it to
 *    4-way, and the exit then unlocks the port and ends serial output.
 *  - **ArduPilot, 4-way:** the ordinary exit.
 *  - **PX4 `esc_4way`:** ignored in MSP mode, the ordinary exit in 4-way. Closing
 *    the port afterwards drops DTR, which ends its session with a reboot.
 *  - **Betaflight:** the ordinary exit in 4-way; its MSP parser discards it.
 *
 * Sent after a clean disconnect it is a second exit, which every firmware above
 * ignores in MSP mode.
 */

import { FOUR_WAY_COMMANDS, encodeFourWayRequest } from '../framing/fourway';

export function flightControllerReleaseFrame (): Uint8Array {
    return encodeFourWayRequest(FOUR_WAY_COMMANDS.cmd_InterfaceExit);
}

/**
 * How long to leave the port open after the frame: the exit's reply, then
 * ArduPilot's `serial_end()`, all within a couple of 115200-baud frame times.
 */
export const RELEASE_SETTLE_MS = 200;
