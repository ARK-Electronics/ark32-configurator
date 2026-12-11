/**
 * ARK32 EEPROM layout 3 -> 4: carry over the ramp an ESC actually flew.
 *
 * Every ARK release from 3.0.1-ark to 32.0 is layout 3, and all of them scaled
 * `max_ramp` (byte 5) by 14.8 V / pack voltage, clamped to 0.5x-1.5x, then
 * truncated it to whole duty counts per 20 kHz tick (ARK32 `runtime_loop.c`
 * `GOV_RAMP_VREF_CV`, `settings.c`). The stored number is therefore not the rate
 * the vehicle flew: the factory 2.0 %/ms ran at 1.0 on any pack above 14.8 V.
 * Layout 4 (ARK32 PR #128) runs the stored value exactly, so the same page
 * would ramp up to twice as fast after a firmware update.
 *
 * The firmware never rewrites the byte. Its first boot stamps layout 4 over the
 * page, after which a layout-3 page can no longer be recognised, so the
 * migration happens in `Am32Session.flash`, which reads the page before it
 * writes the image. A settings file saved from layout-3 firmware carries the
 * same scaled number, so applying one to a layout-4 ESC migrates it too.
 *
 * Only ARK pages migrate. Upstream AM32 never scaled its ramp, and its own
 * layout 4 (2.21: `brake_on_zero_throttle` and `demag_comp` at bytes 13-14,
 * reserved in ARK32) leaves every byte ARK32 uses where it was, so an upstream
 * page already means what ARK32 layout 4 means.
 */

import { SessionError } from '../errors';
import { EepromLayout } from './layout';

/** The layout that scaled the ramp. */
export const SCALED_RAMP_LAYOUT = 3;
/** The first layout that runs the ramp exactly. */
export const EXACT_RAMP_LAYOUT = 4;
/**
 * `MAIN_REVISION` of every ARK release that wrote a scaled-ramp page: 3 for
 * 3.0.x-ark and 3.0.3, 32 for 32.0. Upstream AM32 is on 2.x and never scaled.
 */
export const SCALED_RAMP_FIRMWARE_MAJORS: readonly number[] = [3, 32];
/**
 * Per-cell voltage the migration evaluates the old ramp at. A full LiPo is the
 * highest voltage the pack sees, which made layout 3 ramp slowest, so the
 * migrated value is never faster than anything the vehicle flew on that pack.
 */
export const FULL_CHARGE_CELL_VOLTS = 4.2;
/** Cell counts the configurator accepts for a migration. */
export const MIN_PACK_CELLS = 1;
export const MAX_PACK_CELLS = 16;

/**
 * Per-cell voltages a pack can sit at with the ESCs idle, from a flat Li-ion to
 * a full LiHV. A count outside them can't be the pack the FC is measuring:
 * Betaflight counts cells once, when the pack appears, and can catch the
 * voltage still rising (a 25 V pack counted as 1 cell), and a PX4
 * `BAT1_N_CELLS` can be left from another vehicle.
 */
const MIN_PLAUSIBLE_CELL_VOLTS = 2.8;
const MAX_PLAUSIBLE_CELL_VOLTS = 4.45;
/** Below this the FC isn't measuring the pack, so there is nothing to check against. */
const UNMEASURED_PACK_VOLTS = 1;

/** The FC's cell count if it fits the pack voltage the FC reports, else undefined. */
export function plausibleFcPackCells (cells: number, volts: number): number | undefined {
    if (!Number.isInteger(cells) || cells < MIN_PACK_CELLS || cells > MAX_PACK_CELLS) {
        return undefined;
    }
    if (!(volts >= UNMEASURED_PACK_VOLTS)) {
        return cells;
    }
    const cellVolts = volts / cells;
    return cellVolts >= MIN_PLAUSIBLE_CELL_VOLTS && cellVolts <= MAX_PLAUSIBLE_CELL_VOLTS ? cells : undefined;
}

/** `GOV_RAMP_VREF_CV`: 14.80 V in the firmware's centivolts. */
const RAMP_VREF_CENTIVOLTS = 1480;
/** `RAMP_SPEED_STARTUP` / `_LOW_RPM` / `_HIGH_RPM`: whole counts per tick, both layouts. */
const REGIME_CAPS = { startup: 2, lowRpm: 6, highRpm: 16 } as const;
/** The schema's raw range for `MAX_RAMP`. */
const MIN_RAMP_RAW = 1;
const MAX_RAMP_RAW = 200;

/** A rate per ramp regime, in tenths of %/ms (the unit `MAX_RAMP` is stored in). */
export interface RampRates {
    startup: number;
    lowRpm: number;
    highRpm: number;
}

/** What a ramp migration decided, for logs, the CLI and the UI. */
export interface RampMigrationReport {
    /**
     * Which firmware's ramp was converted: ARK's voltage-scaled layout 3
     * ({@link migrateScaledRamp}), or upstream AM32's `ARK_4IN1_RAMP` build
     * ({@link migrateRampBuildRamp}).
     */
    source: 'ark-layout-3' | 'upstream-ramp-build';
    /** Stored `MAX_RAMP` before, raw tenths of %/ms. */
    from: number;
    /** Stored `MAX_RAMP` after, raw tenths of %/ms. Runs exactly under layout 4. */
    to: number;
    /** The pack the layout-3 ramp was evaluated for; layout 3 only. */
    cells?: number;
    /** The pack voltage the old ramp was evaluated at (full charge); layout 3 only. */
    volts?: number;
    /** What the old firmware ran for `from`, per regime. */
    flew: RampRates;
}

/** Layout 3's scale, Q8 of 14.8 V / pack, clamped to 0.5x-1.5x; 1x below 6 V. */
function scaleQ8 (centivolts: number): number {
    if (centivolts <= 600) {
        return 256;
    }
    return Math.min(384, Math.max(128, Math.floor((RAMP_VREF_CENTIVOLTS * 256) / centivolts)));
}

/**
 * The rate layout-3 firmware ran for a stored `MAX_RAMP` at a pack voltage.
 *
 * Mirrors the firmware exactly. Below 10 (fine mode) the scaled step is applied
 * once every 10th tick in every regime. From 10 up, each regime takes
 * `min(cap, floor(raw / 10))` counts per tick, and the scaled count is truncated
 * with a floor of 1. One count per tick is 1 %/ms (duty 0..2000 at 20 kHz).
 */
export function scaledRampRates (raw: number, packVolts: number): RampRates {
    const scale = scaleQ8(Math.round(packVolts * 100));
    const scaled = (counts: number): number => Math.max(1, Math.floor((counts * scale) / 256));
    if (raw < 10) {
        const tenths = scaled(raw);
        return { startup: tenths, lowRpm: tenths, highRpm: tenths };
    }
    const whole = Math.floor(raw / 10);
    return {
        startup: 10 * scaled(Math.min(REGIME_CAPS.startup, whole)),
        lowRpm: 10 * scaled(Math.min(REGIME_CAPS.lowRpm, whole)),
        highRpm: 10 * scaled(Math.min(REGIME_CAPS.highRpm, whole))
    };
}

/**
 * The layout-4 value for a layout-3 ramp on a pack of `cells` cells.
 *
 * Layout 4 has one rate for every regime (capped 2/6/16 as before), and
 * layout 3 could run a different rate in each, so one number cannot reproduce
 * all three. The migration takes the slowest, evaluated at full charge, so the
 * new firmware never ramps faster than the old one did on this pack in any
 * regime. In practice the startup regime sets it: any stored ramp of 1.0 or more
 * becomes 1.0 above 14.8 V. A pilot who wants the old high-rpm punch back raises
 * the setting, which now means exactly what it says.
 */
export function migrateScaledRamp (raw: number, cells: number): RampMigrationReport {
    if (!Number.isInteger(cells) || cells < MIN_PACK_CELLS || cells > MAX_PACK_CELLS) {
        throw new RangeError(`pack cell count must be a whole number from ${MIN_PACK_CELLS} to ${MAX_PACK_CELLS}, got ${cells}`);
    }
    const volts = Math.round(cells * FULL_CHARGE_CELL_VOLTS * 100) / 100;
    const flew = scaledRampRates(raw, volts);
    const slowest = Math.min(flew.startup, flew.lowRpm, flew.highRpm);
    const to = Math.min(MAX_RAMP_RAW, Math.max(MIN_RAMP_RAW, slowest));
    return { source: 'ark-layout-3', from: raw, to, cells, volts, flew };
}

/**
 * Upstream AM32's `ARK_4IN1_RAMP_F051`: the `ARK_4IN1_F051` board with a 10 kHz
 * control loop and running-regime caps of one count (upstream `Inc/targets.h`),
 * so the same stored ramp runs at half the rate, and never above 0.5 %/ms once
 * the motor runs. ARK32 runs that hardware as `ARK_4IN1_F051`.
 */
export const UPSTREAM_RAMP_BUILD_LAYOUT = 'ARK_4IN1_RAMP';
export const UPSTREAM_RAMP_BUILD_BOARD = 'ARK_4IN1';
const RAMP_BUILD_CAPS = { startup: 2, lowRpm: 1, highRpm: 1 } as const;
/** One count per tick at 10 kHz, in tenths of %/ms (duty 0..2000). */
const RAMP_BUILD_TENTHS_PER_COUNT = 5;

/**
 * The rate upstream's RAMP build ran for a stored `MAX_RAMP`, per regime.
 *
 * Mirrors upstream `main.c`: below 10 the raw value is the step, applied every
 * 10th tick in every regime and not capped; from 10 up each regime takes
 * `min(cap, floor(raw / 10))` counts every tick.
 */
export function rampBuildRates (raw: number): RampRates {
    if (raw < 10) {
        const tenths = (raw * RAMP_BUILD_TENTHS_PER_COUNT) / 10;
        return { startup: tenths, lowRpm: tenths, highRpm: tenths };
    }
    const whole = Math.floor(raw / 10);
    return {
        startup: RAMP_BUILD_TENTHS_PER_COUNT * Math.min(RAMP_BUILD_CAPS.startup, whole),
        lowRpm: RAMP_BUILD_TENTHS_PER_COUNT * Math.min(RAMP_BUILD_CAPS.lowRpm, whole),
        highRpm: RAMP_BUILD_TENTHS_PER_COUNT * Math.min(RAMP_BUILD_CAPS.highRpm, whole)
    };
}

/**
 * The ARK32 value for a ramp stored by upstream's RAMP build: the slowest rate it
 * ran, as for layout 3, rounded down to the 0.1 %/ms the page can hold. Anything
 * from 1.0 up becomes 0.5 %/ms, the running cap; a stored 0.1 (which ran 0.05)
 * becomes 0.1, the slowest ARK32 runs.
 */
export function migrateRampBuildRamp (raw: number): RampMigrationReport {
    const flew = rampBuildRates(raw);
    const slowest = Math.floor(Math.min(flew.startup, flew.lowRpm, flew.highRpm));
    const to = Math.min(MAX_RAMP_RAW, Math.max(MIN_RAMP_RAW, slowest));
    return { source: 'upstream-ramp-build', from: raw, to, flew };
}

/**
 * `page` with a RAMP build's ramp converted, or null when this flash is not that
 * move: an ESC running the RAMP build taking an image that runs the ramp
 * exactly. Nothing else needs marking: the flash replaces the firmware name, so
 * a second flash sees `ARK_4IN1` and leaves the converted value alone.
 */
export function planRampBuildMigration (page: Uint8Array, targetLayout: number | null, escFirmwareName: string | null): { page: Uint8Array, report: RampMigrationReport } | null {
    // Upstream 2.18's page (layout 2) holds its firmware name where 2.19+ keeps the ramp, and
    // ARK32 resets those bytes on a page below layout 3 anyway.
    if (targetLayout === null || targetLayout < EXACT_RAMP_LAYOUT || escFirmwareName === null ||
        boardLayoutOf(escFirmwareName) !== UPSTREAM_RAMP_BUILD_LAYOUT ||
        (page[EepromLayout.LAYOUT_REVISION.offset] ?? 0) < SCALED_RAMP_LAYOUT) {
        return null;
    }
    const report = migrateRampBuildRamp(page[EepromLayout.MAX_RAMP.offset] ?? 0);
    const out = new Uint8Array(page);
    out[EepromLayout.MAX_RAMP.offset] = report.to;
    return { page: out, report };
}

/** `ARK_4IN1_RAMP` for `ARK_4IN1_RAMP_F051`: the firmware name less its MCU suffix. */
export function boardLayoutOf (firmwareName: string): string {
    return firmwareName.slice(0, firmwareName.lastIndexOf('_'));
}

/**
 * True when `page` needs its ramp migrated to run under `targetLayout`: the
 * page is an ARK layout-3 page, and the target runs layout 4 or later. The
 * target is the firmware image being flashed, or the ESC a saved settings
 * file is applied to. `targetLayout` is null for an image that does not
 * declare its layout (every image built before ARK32 PR #134), which never
 * migrates.
 */
export function needsRampMigration (page: Uint8Array, targetLayout: number | null): boolean {
    return targetLayout !== null && targetLayout >= EXACT_RAMP_LAYOUT &&
        page[EepromLayout.LAYOUT_REVISION.offset] === SCALED_RAMP_LAYOUT &&
        SCALED_RAMP_FIRMWARE_MAJORS.includes(page[EepromLayout.MAIN_REVISION.offset] ?? -1);
}

/**
 * The migrated page: `MAX_RAMP` replaced and the layout byte set to 4, nothing
 * else touched. Setting the layout byte makes the migration happen once: a
 * second flash before the ESC has booted reads a layout-4 page and leaves it
 * alone, rather than scaling an already-migrated value again. The new
 * firmware still stamps its own version bytes on first boot, and a later
 * layout upgrades from 4 itself.
 */
export function applyRampMigration (page: Uint8Array, cells: number): { page: Uint8Array, report: RampMigrationReport } {
    const report = migrateScaledRamp(page[EepromLayout.MAX_RAMP.offset] ?? 0, cells);
    const out = new Uint8Array(page);
    out[EepromLayout.MAX_RAMP.offset] = report.to;
    out[EepromLayout.LAYOUT_REVISION.offset] = EXACT_RAMP_LAYOUT;
    return { page: out, report };
}

/**
 * `page` migrated for `targetLayout`, or null when it needs no migration.
 *
 * The one gate the flash and a settings-file apply both go through, so neither
 * can write a layout-3 ramp to layout-4 firmware unconverted. A migration
 * without a usable cell count is refused with `SessionError('migration')`.
 */
export function planRampMigration (
    page: Uint8Array,
    targetLayout: number | null,
    cells: number | undefined,
    target?: number
): { page: Uint8Array, report: RampMigrationReport } | null {
    if (!needsRampMigration(page, targetLayout)) {
        return null;
    }
    if (cells === undefined) {
        throw new SessionError(
            'migration',
            `the ramp was stored for the voltage-scaled ramp of earlier ARK firmware, and EEPROM layout ${targetLayout} ` +
            'runs it exactly. Migrating it needs the pack\'s cell count; nothing was written',
            { target }
        );
    }
    if (!Number.isInteger(cells) || cells < MIN_PACK_CELLS || cells > MAX_PACK_CELLS) {
        throw new SessionError(
            'migration',
            `pack cell count must be a whole number from ${MIN_PACK_CELLS} to ${MAX_PACK_CELLS}, got ${cells}`,
            { target }
        );
    }
    return applyRampMigration(page, cells);
}

/** `2.0` from raw `20`. */
export function formatRampRaw (raw: number): string {
    // Upstream's RAMP build ran some settings at 0.05 %/ms steps.
    return (raw / 10).toFixed(Number.isInteger(raw) ? 1 : 2);
}

/** One line for logs and the CLI: `ramp 2.0 -> 1.0 %/ms (flew 1.0/1.0/1.0 on 6S)`. */
export function describeRampMigration (report: RampMigrationReport): string {
    const flew = [report.flew.startup, report.flew.lowRpm, report.flew.highRpm].map(formatRampRaw);
    const ran = flew.every(rate => rate === flew[0]) ? flew[0] : flew.join('/');
    if (report.source === 'upstream-ramp-build') {
        return `ramp ${formatRampRaw(report.from)} -> ${formatRampRaw(report.to)} %/ms ` +
            `(upstream's ARK_4IN1_RAMP build ran ${ran} %/ms; ARK32 runs the setting exactly)`;
    }
    return `ramp ${formatRampRaw(report.from)} -> ${formatRampRaw(report.to)} %/ms ` +
        `(layout 3 ran ${ran} %/ms on ${report.cells}S at full charge; layout 4 runs the setting exactly)`;
}
