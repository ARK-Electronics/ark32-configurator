/**
 * `ark32-cli info` and `ark32-cli enumerate`.
 *
 * `info` deliberately stops at `connect()` and does **not** enter passthrough --
 * block 5's design decision 10, for the same reason the app stopped doing it: on
 * ArduPilot, entering passthrough holds every ESC in its bootloader for as long as
 * the session lasts. Asking what flight controller this is should not stop the
 * motors.
 */

import { formatEscFirmwareVersion } from 'am32-core/firmware-version';
import { describePageState, pageState } from 'am32-core/eeprom/page-state';
import type { Am32Session, FcInfo } from 'am32-core/session';
import { EXIT_OK, exitCodeForTargets } from '../exit';
import type { CommandOutcome } from '../report';

/** The FC facts, in one shape shared by `info` and `enumerate`. */
export function fcData (fc: FcInfo, escCount: number | null): Record<string, unknown> {
    return {
        fc: {
            variant: fc.variantId || null,
            apiVersion: `${fc.apiVersion.major}.${fc.apiVersion.minor}`,
            /**
             * `MSP_MOTOR_CONFIG` byte 6 -- the authoritative *motor* count on both
             * firmwares. Not the same number as `escCount`, which is the
             * `MSP_SET_PASSTHROUGH` reply and the only thing that bounds which
             * channels can be addressed. On Betaflight the two can differ.
             */
            motorCount: fc.motorCount,
            escCount,
            connectMs: fc.connectMs,
            waitedForMavlinkWindow: fc.waitedForMavlinkWindow,
            battery: fc.battery
                ? {
                    cells: fc.battery.cells,
                    capacityMah: fc.battery.capacityMah,
                    voltage: fc.battery.voltage,
                    mahDrawn: fc.battery.mahDrawn,
                    amps: fc.battery.amps,
                    state: fc.battery.state
                }
                : null
        }
    };
}

export function commandInfo (fc: FcInfo): CommandOutcome {
    const lines = [
        `flight controller  ${fc.variantId || 'unknown'}`,
        `MSP API            ${fc.apiVersion.major}.${fc.apiVersion.minor}`,
        `motors             ${fc.motorCount}`,
        `connected in       ${fc.connectMs}ms${fc.waitedForMavlinkWindow ? ' (after the MAVLink idle window)' : ''}`
    ];

    if (fc.battery) {
        lines.push(`battery            ${fc.battery.voltage.toFixed(2)}V, ${fc.battery.cells} cell(s)`);
    }

    return { data: fcData(fc, null), lines, exitCode: EXIT_OK };
}

/**
 * `ark32-cli enumerate`.
 *
 * A flight controller that reported **zero** channels never reaches here: `run.ts`
 * rejects that in `withRig`, right after `enterPassthrough`, so that every
 * per-channel command reports it identically rather than each one deciding for
 * itself. See the comment there for why it is exit 2 and not an empty success.
 */
export function commandEnumerate (
    fc: FcInfo,
    escCount: number,
    results: Awaited<ReturnType<Am32Session['enumerate']>>
): CommandOutcome {
    const escs = results.map(result => ({
        esc: result.target + 1,
        target: result.target,
        ok: result.ok,
        mcu: result.ok ? result.info?.meta.am32.mcuType ?? null : null,
        firmwareName: result.ok ? result.info?.meta.am32.fileName ?? null : null,
        firmwareVersion: result.ok
            ? formatEscFirmwareVersion(
                result.info?.settings ?? {},
                result.info?.meta.am32.firmwareVersion
            )
            : null,
        bootloaderVersion: result.ok ? result.info?.bootloader.version ?? null : null,
        layoutRevision: result.ok ? result.info?.settings.LAYOUT_REVISION ?? null : null,
        pageState: result.ok && result.info ? pageState(result.info.settingsBuffer) : null,
        error: result.ok ? null : result.error ?? null,
        /**
         * Always null, unlike every other per-channel command's `escs[]`.
         * `Am32Session.enumerate` returns `EscResult`, which carries a message and
         * no reason -- it is the one per-channel API that swallows failures itself
         * rather than throwing, so there is no `SessionError` left to read one off.
         * Reported as null rather than omitted so the array's keys do not depend on
         * the outcome; if a script needs the reason here, adding it to `EscResult`
         * in `am32-core` is the fix.
         */
        reason: null
    }));

    // An unfinished flash reads back the old version from the name block the flash had not reached yet,
    // so the version alone would call it healthy.
    const lines = escs.map((esc) => {
        if (!esc.ok) {
            return `ESC #${esc.esc}  FAILED ${esc.error ?? ''}`;
        }
        const attention = esc.pageState ? describePageState(esc.pageState) : null;
        return `ESC #${esc.esc}  ok     ${esc.firmwareName ?? 'unnamed'} ` +
          `v${esc.firmwareVersion}  bootloader ${String(esc.bootloaderVersion)}  ` +
          `layout ${String(esc.layoutRevision)}` +
          (attention ? `\n          ${attention}` : '');
    });

    return {
        data: { ...fcData(fc, escCount), escs },
        lines,
        exitCode: exitCodeForTargets(results.map(result => ({ ok: result.ok })))
    };
}
