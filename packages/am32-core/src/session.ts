/**
 * `Am32Session` -- the one programmatic interface to a flight controller and
 * its ESCs.
 *
 * Everything above this line is a client: the Nuxt app (block 5) and the `ark32-cli`
 * CLI (block 7) both drive it, so there is never a second protocol stack. Rules
 * the firmware imposes are enforced *here*, where a caller cannot get them
 * wrong, rather than documented in a comment a caller can skip:
 *
 *  - **`connect()` probes before it waits.** ArduPilot hands the port to MSP
 *    only after 4 s with no valid MAVLink; Betaflight has no such rule. The app
 *    paid the wait unconditionally, so every Betaflight connect cost 4.5 s for
 *    nothing. Audit item **H**. See `fc/msp-session.ts` for why probing first is
 *    sound and not merely optimistic.
 *  - **`enumerate()` returns per-target results and never throws on a partial
 *    failure.** The old handler pushed an entry with no `data` when an ESC
 *    failed and then dereferenced `.data.settingsBuffer` across all of them, so
 *    one bad channel took the other three down with a `TypeError` out of a click
 *    handler. Audit item **B**. Partial enumeration is the expected case here,
 *    not an exception.
 *  - **MSP is refused while in passthrough.** On Betaflight the frame is
 *    swallowed unanswered (serial_4way.c:453-461); on ArduPilot it is *worse* --
 *    a `$` between 4-way frames silently leaves passthrough and calls
 *    `serial_end()` (AP_BLHeli.cpp:1242-1246), disconnecting every ESC, so the
 *    reply arrives and the *next* 4-way command is the one that fails. The plan
 *    calls ArduPilot's behaviour "multiplexed"; it is a mode switch with a side
 *    effect. Either way the answer is the same: do not.
 *  - **No timeout is a parameter.** They all come from `TimeoutPolicy`, which
 *    adopts the FC's own budgets once `connect()` has identified it.
 *
 * `writeSettings` and `flash` arrived in block 5 rather than block 4 for a
 * structural reason worth recording: block 5 deletes the app's `src/communication`
 * stack, and it has no choice -- a `SerialPort` can be opened once, and two
 * `Link`s over one transport would each have their own mutex, so the legacy stack
 * and this session cannot share a port. The app's Save and Flash buttons
 * therefore have nowhere else to call. What they are is a behaviour-preserving
 * move of the code the app already ran. **Block 6 still owns read-back
 * verification** (which must exempt EEPROM byte 2, the one the bootloader stamps
 * with its own version) **and `applyDefaults`.**
 */

import { bytesEqual } from './bytes';
import { VirtualClock, createSystemClock, type Clock } from './clock';
import { decodeSettings, encodeSettings } from './eeprom/codec';
import { BOOT_BYTE_CONFIGURED, pageState } from './eeprom/page-state';
import { DEFAULT_STARTUP_MELODY } from './eeprom/defaults';
import { boardDefaultSettings, factoryDefaultsFor } from './eeprom/factory-defaults';
import { EEPROM_SIZE, EepromLayout, type EscSettings } from './eeprom/layout';
import { contextFromImage, isPreservedOnDefaults, resolveSchema, validateSchema, type EepromSchema } from './eeprom/schema';
import { bundledSchemaInfo, type LoadedSchema } from './eeprom/schema-loader';
import { SessionError, causedBySessionError, describeError } from './errors';
import {
    SessionEmitter,
    type LogLevel,
    type MotorTestStatus,
    type SessionEventName,
    type SessionListener,
    type SessionState
} from './events';
import { FourWaySession } from './esc/fourway-session';
import { MotorTest } from './fc/motor-test';
import { MspSession, type FcInfo } from './fc/msp-session';
import { MSP_COMMANDS } from './framing/msp';
import { fillImage, parseHex, type HexData } from './hex';
import { Link, type LinkOptions } from './link/link';
import { DEFAULT_TIMEOUT_POLICY, TimeoutPolicy } from './link/timeout-policy';
import {
    FIRMWARE_NAME_PATTERN,
    parseEepromLayoutTag,
    parseFirmwareNameRegion
} from './firmware-version';
import {
    EXACT_RAMP_LAYOUT,
    UPSTREAM_RAMP_BUILD_BOARD,
    UPSTREAM_RAMP_BUILD_LAYOUT,
    boardLayoutOf,
    describeRampMigration,
    planRampBuildMigration,
    planRampMigration,
    type RampMigrationReport
} from './eeprom/ramp-migration';
import { setUpPx4UsbForPassthrough } from './fc/mavlink';
import { Mcu, createMcuInfo, type McuInfo } from './mcu';
import { decodeBytesZ } from './text';
import type { Transport } from './transport';

export type { FcApiVersion, FcBattery, FcInfo } from './fc/msp-session';
export type { FcQuirks, MspInPassthrough } from './fc/quirks';
export { SessionError } from './errors';
export type { SessionErrorReason } from './errors';
export { MOTOR_KEEPALIVE_MS, MOTOR_THROTTLE_MAX } from './fc/motor-test';
export type {
    EscEvent,
    LogEvent,
    MotorTestPhase,
    MotorTestStatus,
    ProgressEvent,
    SessionEventName,
    SessionEvents,
    SessionState,
    StateEvent
} from './events';

/**
 * One channel's outcome from {@link Am32Session.enumerate}.
 *
 * `ok: false` carries an `error` string and no `info`; there is no third shape,
 * which is what makes the caller's `if (result.ok)` exhaustive.
 *
 * Note `am32-sim` exports an unrelated `EscResult` describing one *bootloader
 * operation* (`{ ack, data, durationMs, returnedBytes }`). The two are
 * structurally disjoint, so TypeScript separates them, but a file importing both
 * should alias one.
 */
export interface EscResult {
    /** Zero-based channel, as `cmd_DeviceInitFlash` numbers them. */
    target: number;
    ok: boolean;
    info?: McuInfo;
    error?: string;
}

/**
 * What {@link Am32Session.writeSettings} did.
 *
 * The plan's API sketch has it returning `EscSettings`; it returns this instead
 * because the caller needs two more things the settings object cannot carry. The
 * app mirrors `image` into its `settingsBuffer` -- the buffer a *later* write
 * starts from, and what `EscView` reads the boot byte out of -- and `changed`
 * distinguishes "written" from "there was nothing to write", which is a log line
 * the app has always produced.
 */
export interface WriteSettingsResult {
    /** Zero-based channel. */
    target: number;
    /**
     * False when the patch encoded to the same 192 bytes the ESC already had, in
     * which case nothing was put on the wire.
     */
    changed: boolean;
    /**
     * True when the ESC's own bytes were confirmed by a read.
     *
     * False only when the caller passed `{ verify: false }` *and* something was
     * written. A `changed: false` result is `verified: true`: the fresh read the
     * patch was encoded onto is itself the proof that the ESC holds these bytes.
     */
    verified: boolean;
    /** The settings as they now stand, decoded from the image below. */
    settings: EscSettings;
    /**
     * The 192 bytes the ESC holds.
     *
     * With verification on this is the **read-back** image, so byte 2 carries the
     * bootloader's real version rather than whatever the host sent -- which is what
     * makes it safe for a client to mirror into a `settingsBuffer` and start the
     * next write from. With `{ verify: false }` it is what the host sent, and byte
     * 2 is then a guess (the bootloader replaces it inside every write to the
     * EEPROM base, `AM32-bootloader/main.c:517-525`).
     */
    image: Uint8Array;
}

export interface WriteSettingsOptions {
    /**
     * Read the page back and compare it, byte for byte, before reporting success.
     * Default true.
     *
     * The plan's `writeSettings(target, patch, opts?)` third parameter, and block
     * 7's `--no-verify`. Turning it off saves one 192-byte exchange per ESC and
     * gives up the only thing that catches a write the flight controller reported
     * as OK without the ESC ever confirming it (`AP_BLHeli.cpp:928-932`).
     */
    verify?: boolean;
}

export interface ApplyDefaultsOptions extends WriteSettingsOptions {
    /**
     * The default image to apply. Without one, an ARK board gets ARK32's
     * production defaults for its firmware name and layout
     * (`eeprom/factory-defaults.ts`) and any other board AM32's own
     * `default_settings[]` (`eeprom/defaults.ts`). Neither needs a network,
     * which is what makes this usable from the CLI and from a deployment with no
     * firmware catalog.
     *
     * A shorter image is fine and is the normal case: the served
     * `/api/eeprom/<board>?version=N` files are the same 48 bytes, and every field
     * that does not fit is simply not part of the patch.
     */
    image?: Uint8Array;
    /**
     * Layout revision to decode `image` with. Defaults to the ESC's own, read
     * from the page this write is about to be built on.
     *
     * The plan sketches this as a positional `applyDefaults(target,
     * layoutRevision)`. It is an option because the right value is the ESC's, and a
     * caller that has to supply it can get it wrong -- the app used to clamp
     * anything above 3 to 2 while the server clamped it to 3.
     */
    layoutRevision?: number;
}

export interface FlashOptions {
    /**
     * Write the image even though its embedded firmware name does not match the
     * ESC's. The app's "Ignore current mcu layout" checkbox, and block 7's
     * `--allow-mcu-mismatch`.
     */
    allowMcuMismatch?: boolean;
    /**
     * Read every chunk back and compare it before moving on. Default true.
     *
     * It roughly doubles the wire time of a flash, and it is what turns a
     * corrupted page from an unrecoverable failure into a retried one -- see
     * `writeFirmware`.
     */
    verify?: boolean;
    /**
     * Series cell count of the pack the ESC flies on. Needed only when the hex
     * runs EEPROM layout 4 or later and the ESC holds an ARK layout-3 page: the
     * stored ramp is then migrated to the rate layout 3 actually flew on this
     * pack (`eeprom/ramp-migration.ts`). Without it such a flash is refused
     * with `SessionError('migration')` before anything is written; for any
     * other flash it is ignored.
     *
     * The app pre-fills it from the FC's `MSP_BATTERY_STATE`, except on
     * ArduPilot, whose answer is a guess: a fixed 4S before 4.7, which
     * `MspSession` discards as too short, and round(volts / 3.85) from 4.7 on,
     * which calls a charged 6S 7S. There the pilot has to say.
     */
    packCells?: number;
}

export interface Am32SessionOptions {
    /** One validated living document, resolved separately for each connected ESC. */
    schema?: EepromSchema;
    schemaInfo?: LoadedSchema;
    transport: Transport;
    /** Real time in production, {@link VirtualClock} in tests. */
    clock?: Clock;
    policy?: TimeoutPolicy;
    link?: Omit<LinkOptions, 'clock'>;

    /** Total attempts for a routine 4-way exchange. */
    fourWayRetries?: number;
    /** Total attempts for `cmd_DeviceInitFlash`. */
    initFlashRetries?: number;
    /** Total attempts for a routine MSP exchange. */
    mspRetries?: number;

    /** Budget for the probe-then-wait connect, including the idle window. */
    idleWindowMs?: number;
    /** Gap between polls inside the idle window. */
    pollIntervalMs?: number;

    /**
     * Settle after `MSP_SET_PASSTHROUGH` before the first soft-serial command.
     *
     * The number is set by the *ESC*, not the FC. An AM32 application has no
     * boot-init detector; the only road to its bootloader is the unarmed
     * signal-loss watchdog, exactly 2.0 s after passthrough starves the DShot
     * stream (`Src/faults.c:83-108`, 40000 ticks at 20 kHz). The app's 2000 ms
     * inherited from the web app sat precisely on that boundary, so the first
     * init-flash raced the ESC's own reset -- and an attempt whose TX landed in
     * the bootloader's ~55 ms boot window bounced it back to the app
     * (bootloader v15 jumps on any float-phase low, `main.c:884`), after which
     * the retry traffic itself kept re-arming the app's input detection so it
     * never starved again. Seen on hardware as ~30% of single-ESC commands
     * failing all ten init attempts. 2500 ms waits the reset out: by the first
     * TX the bootloader is resident, listening, and alone on the line. Free
     * under a virtual clock.
     */
    passthroughSettleMs?: number;

    /**
     * Settle between ESC channels during an enumerate.
     *
     * Also carried over from the app: PR #1 added it because leftover
     * soft-serial state disproportionately killed the last channel.
     */
    interEscDelayMs?: number;

    /** Baud rate for `transport.open()` when `connect()` has to open it. */
    baudRate?: number;

    /**
     * How long after leaving passthrough the motor test waits before it
     * accepts throttle. Covers an AM32 ESC's boot: the 1.4 s startup tune
     * (ARK32 `Src/sounds.c:122,183-195`) and then a second of zero throttle
     * before it arms (`Src/control_loop.c:580-582`).
     */
    escArmMs?: number;

    /** Gap between `MSP_SET_MOTOR` frames while a motor test runs. */
    motorKeepaliveMs?: number;
}

const DEFAULT_PASSTHROUGH_SETTLE_MS = 2500;
const DEFAULT_ESC_ARM_MS = 3000;

/** Betaflight `FEATURE_3D` (config/feature.h:59). */
const BETAFLIGHT_FEATURE_3D = 1 << 12;
const DEFAULT_INTER_ESC_DELAY_MS = 300;
const DEFAULT_BAUD_RATE = 115200;

/**
 * Reopens one connect may spend on a transport that closed under it. One covers
 * a transient failure; a port that fails again straight after reopening has a
 * persistent fault, and retrying only repeats it.
 */
const CONNECT_REOPENS = 1;

/**
 * The AM32 firmware name lives in the 32 bytes below the EEPROM page
 * (`ADDRESS_MAGIC_FILE_NAME`, AM32-bootloader `main.c:556-559`). ARK images
 * also embed the ship version as a second C-string after the first NUL; see
 * `parseFirmwareNameRegion`.
 */
const FIRMWARE_NAME_BYTES = 32;

/**
 * Bytes per `cmd_DeviceWrite` while streaming a firmware image.
 *
 * 256 is the 4-way parameter maximum and what the app has always used. Each
 * chunk is even-length and 256-aligned, which is what the bootloader's
 * halfword programming and its erase-on-page-aligned-write rule require.
 */
const FLASH_CHUNK_BYTES = 0x100;

/**
 * The one byte a write to the EEPROM base does not read back.
 *
 * A `CMD_PROG_FLASH` whose address is *exactly* `EEPROM_START_ADD` and whose
 * payload is longer than two bytes has `payLoadBuffer[2]` replaced with the
 * bootloader's own `BOOTLOADER_VERSION` before anything reaches flash
 * (`AM32-bootloader/bootloader/main.c:517-525`; the version is 18 at
 * `Inc/version.h:5`). Re-verified with a subagent for this block, together with
 * the two facts that make the exemption exactly this narrow: it is the **only**
 * substitution anywhere on the write path, and the read path returns raw flash
 * with no special case for the EEPROM page. So bytes 0, 1 and 3..191 must match
 * byte for byte, and byte 2 never can.
 *
 * Note the condition is the address being *equal* to the base, not merely inside
 * the page -- a mid-page write is not patched. Since a settings write must be the
 * whole page anyway (see `writeSettingsImpl`), that distinction never bites, but
 * it is why the exemption belongs to the settings-page write rather than to
 * `verifyRange` in general.
 */
const BOOTLOADER_STAMPED_OFFSET = EepromLayout.BOOT_LOADER_REVISION.offset;

const EEPROM_VERIFY_EXEMPT: ReadonlySet<number> = new Set([BOOTLOADER_STAMPED_OFFSET]);

/**
 * Write-then-verify attempts for one settings page or one firmware page.
 *
 * Four, which is AM32's own `BL_MAX_PAGE_ATTEMPTS`
 * (`AM32/Src/bootloader_update.c:44`): the firmware's bootloader updater programs
 * a 256-byte chunk, compares it, and on a mismatch restarts at the page base,
 * giving up on the whole update after four attempts at any one page. This code
 * does the same thing from the other side of the 4-way link, so it uses the same
 * number rather than inventing one.
 *
 * These attempts sit **on top of** the link's ten per exchange. The two are not
 * redundant: the link retries an exchange that failed, and this retries an
 * exchange that *succeeded* and did not take effect.
 */
const PAGE_WRITE_ATTEMPTS = 4;

/**
 * Marker for a failure that erasing the page and writing it again could repair.
 *
 * Thrown by `writeAndVerifyRange` and caught by the two retry loops, so that
 * *where* a failure came from decides whether to write again -- rather than a
 * predicate over error reasons, which cannot tell a rejected write from a rejected
 * read (both are `esc-command` with an ACK) and so cannot answer the question.
 *
 * `channelLost` marks the second repairable flavour (issue #10): the write's
 * *verify read* failed as an exchange too, meaning the channel itself went
 * away mid-write rather than the page being bad. The rewrite can only succeed
 * after `cmd_DeviceInitFlash` brings the bootloader back, so the loops re-init
 * before this flavour's retry.
 */
class RetryablePageFailure extends Error {
    constructor (readonly failure: unknown, readonly channelLost = false) {
        super(describeError(failure));
        this.name = 'RetryablePageFailure';
    }
}

/**
 * Init-flash attempts when a channel vanishes mid-write.
 *
 * Four walks the ladder across one full deaf cycle of a bounced ESC -- delays
 * of 300, 3600 and 300 ms bracket the startup tune plus the 2.0 s signal-loss
 * watchdog (see `FOUR_WAY_INIT_RETRY_DELAYS_MS`) -- while keeping the cost on
 * a channel that is truly gone to a single bounded walk, after which the
 * write's own failure propagates. Ten attempts here would spend ~13 s per page
 * attempt on a pulled wire for no possible gain.
 */
const CHANNEL_RECOVERY_INIT_RETRIES = 4;

/**
 * True when the ESC answered and said no, as against not answering.
 *
 * `ack` is set only when `validate` had a reply to parse, so a non-OK ACK has one
 * and a timeout does not. Note this does **not** identify a dead channel: an
 * unresponsive ESC makes the *flight controller* answer `ACK_D_GENERAL_ERROR` on
 * its behalf, so a pulled signal wire looks exactly like a bootloader that refused
 * the write. Telling those apart is what the read-back is for.
 */
function rejectedByEsc (error: unknown): boolean {
    const inner = causedBySessionError(error);
    return inner?.reason === 'esc-command' && inner.ack !== undefined;
}

/** True when a read-back showed the ESC holding something else. */
function isVerifyMismatch (error: unknown): boolean {
    return causedBySessionError(error)?.reason === 'esc-verify';
}

function motorTestRefusal (fc: FcInfo): string {
    if (fc.variant === 'ardupilot') {
        return 'ArduPilot cannot run this motor test: it sends DShot zero whenever it is disarmed and ' +
            'ignores MSP while armed, so MSP_SET_MOTOR never reaches a motor. Use the ground station\'s ' +
            'motor test instead.';
    }
    return `the motor test is only verified on Betaflight; the flight controller identified as ${fc.variantId || 'unknown'}`;
}

export class Am32Session {
    readonly schema: EepromSchema;
    readonly schemaInfo: LoadedSchema;
    private readonly schemaLoggedTargets = new Set<number>();
    private readonly transport: Transport;
    private readonly clock: Clock;
    private readonly link: Link;
    private readonly msp: MspSession;
    private readonly fourWay: FourWaySession;
    private readonly motorTest: MotorTest;
    private readonly emitter = new SessionEmitter();

    private readonly passthroughSettleMs: number;
    private readonly interEscDelayMs: number;
    private readonly baudRate: number;
    private readonly escArmMs: number;

    /** When passthrough last ended and the ESCs were sent back to their firmware. */
    private escsResetAt = Number.NEGATIVE_INFINITY;
    /** The motor test disabled arming on the FC and has not re-enabled it. */
    private armingDisabled = false;

    private stateValue: SessionState = 'idle';
    private fcInfo: FcInfo | null = null;
    private escCountValue = 0;
    private reopensLeft = 0;

    /**
     * Mutex: the tail of the chain of session operations.
     *
     * `Link` serialises one *exchange*; this serialises one *sequence of them*,
     * and the difference is the whole ball game. A 4-way `cmd_DeviceRead` acts on
     * whichever channel the last `cmd_DeviceInitFlash` selected, so two
     * overlapping `enumerate()` calls interleave into the link's single FIFO and
     * steal each other's channel selection -- one run comes back with ESC #0's
     * EEPROM image filed under target 1, `ok: true`, no error and no warning.
     * Block 6's `writeSettings` builds its outgoing buffer from that image, so
     * the same race writes one ESC's settings into another.
     *
     * Every public method's guard is a synchronous check before its first
     * `await`, and `setState` only happens after one resolves. Without this
     * chain those guards are decorative: a second caller passes them all while
     * the first is still in flight. Two clicks on a Read button is enough.
     */
    private tail: Promise<unknown> = Promise.resolve();

    constructor (options: Am32SessionOptions) {
        this.schemaInfo = options.schemaInfo ?? (options.schema ? { schema: options.schema, source: 'bundled', sha256: 'provided' } : bundledSchemaInfo());
        validateSchema(this.schemaInfo.schema);
        this.schema = this.schemaInfo.schema;
        this.transport = options.transport;
        this.clock = options.clock ?? createSystemClock();
        this.passthroughSettleMs = Math.max(0, options.passthroughSettleMs ?? DEFAULT_PASSTHROUGH_SETTLE_MS);
        this.interEscDelayMs = Math.max(0, options.interEscDelayMs ?? DEFAULT_INTER_ESC_DELAY_MS);
        this.baudRate = options.baudRate ?? DEFAULT_BAUD_RATE;
        this.escArmMs = Math.max(0, options.escArmMs ?? DEFAULT_ESC_ARM_MS);

        const log = (level: LogLevel, message: string) => this.emitter.emit('log', { level, message });
        const policy = options.policy ?? DEFAULT_TIMEOUT_POLICY;

        this.link = new Link(this.transport, {
            ...options.link,
            clock: this.clock,
            log: options.link?.log ?? (message => log('info', message))
        });

        this.msp = new MspSession({
            link: this.link,
            clock: this.clock,
            policy,
            log,
            retries: options.mspRetries,
            idleWindowMs: options.idleWindowMs,
            pollIntervalMs: options.pollIntervalMs,
            ensureOpen: () => this.reopenIfClosed()
        });

        this.fourWay = new FourWaySession({
            link: this.link,
            policy,
            log,
            retries: options.fourWayRetries,
            initRetries: options.initFlashRetries
        });

        this.motorTest = new MotorTest({
            msp: this.msp,
            clock: this.clock,
            log,
            keepaliveMs: options.motorKeepaliveMs,
            emit: status => this.emitter.emit('motors', status)
        });
    }

    // ---- state -------------------------------------------------------------

    get state (): SessionState {
        return this.stateValue;
    }

    /** Null until {@link connect} succeeds. */
    get fc (): FcInfo | null {
        return this.fcInfo;
    }

    /**
     * Channels the FC said it will address, from the `MSP_SET_PASSTHROUGH`
     * reply. Zero until {@link enterPassthrough} has run.
     */
    get escCount (): number {
        return this.escCountValue;
    }

    get inPassthrough (): boolean {
        return this.stateValue === 'passthrough' || this.stateValue === 'enumerating';
    }

    /** The motor test as it stands. Also emitted as `motors` on every change. */
    get motors (): MotorTestStatus {
        return this.motorTest.status;
    }

    /** Link counters -- attempts, timeouts, drains, discarded bytes. */
    get stats () {
        return this.link.stats;
    }

    on<K extends SessionEventName> (event: K, listener: SessionListener<K>): () => void {
        return this.emitter.on(event, listener);
    }

    // ---- lifecycle ---------------------------------------------------------

    /**
     * Identify the flight controller, opening the transport first if the caller
     * has not.
     *
     * Betaflight is answered on the first frame; ArduPilot pays the MAVLink idle
     * window only when it actually has one to sit out.
     */
    connect (): Promise<FcInfo> {
        return this.exclusive(() => this.connectImpl());
    }

    private async connectImpl (): Promise<FcInfo> {
        if (this.stateValue === 'disconnected') {
            throw new SessionError('transport', 'session already disconnected; build a new one');
        }
        this.requireMspAvailable('connect');
        if (this.motorTest.active) {
            throw new SessionError('motor-test', 'connect: end the motor test first');
        }

        this.setState('connecting');
        this.emitter.emit('progress', { phase: 'connect', current: 0, total: 1 });

        if (!this.transport.isOpen) {
            try {
                await this.transport.open({ baudRate: this.baudRate });
            } catch (error) {
                this.setState('idle');
                throw new SessionError('transport', `could not open the port: ${describeError(error)}`, {
                    cause: error
                });
            }
        }

        let info: FcInfo;
        this.reopensLeft = CONNECT_REOPENS;
        try {
            info = await this.msp.connect();
        } catch (error) {
            this.setState('idle');
            throw error;
        }

        // One place adopts the FC's budgets; every call site below inherits them.
        this.fourWay.policy = this.msp.policy;
        this.fcInfo = info;
        this.setState('connected');

        this.emitter.emit('log', {
            level: 'info',
            message: `connected to ${info.variantId || 'an unknown FC'} ` +
                `(MSP API ${info.apiVersion.major}.${info.apiVersion.minor}, ` +
                `${info.motorCount} motor(s)) in ${info.connectMs}ms` +
                (info.waitedForMavlinkWindow ? ', after the MAVLink idle window' : '')
        });
        this.emitter.emit('progress', { phase: 'connect', current: 1, total: 1 });

        return info;
    }

    /**
     * Enter 4-way passthrough and return the channel count the FC reports.
     *
     * A count of zero is not an error and not a state to stay in. Betaflight
     * installs the blocking `esc4wayProcess` **unconditionally**, even when it
     * has just answered that there are no ESCs (msp.c:328-333 is not guarded by
     * the count), so a host that shrugs at zero is left trapped in a loop with
     * nothing to talk to and only `cmd_InterfaceExit` gets it out. So: exit, log
     * it, and return 0.
     */
    enterPassthrough (): Promise<number> {
        return this.exclusive(() => this.enterPassthroughImpl());
    }

    private async enterPassthroughImpl (): Promise<number> {
        this.requireConnected();

        if (this.inPassthrough) {
            return this.escCountValue;
        }
        if (this.stateValue === 'motor-test') {
            this.emitter.emit('log', { level: 'info', message: 'ending the motor test to enter passthrough' });
            this.motorTest.halt();
            await this.endMotorTestImpl();
        }

        this.emitter.emit('progress', { phase: 'passthrough', current: 0, total: 1 });
        const count = await this.msp.enterPassthrough();

        // The FC is in passthrough from the moment it sends that reply, whatever
        // the count was -- so the state has to move before any early return, or
        // an exit would be skipped and the next MSP call would hang.
        this.escCountValue = count;
        this.setState('passthrough');

        if (count === 0) {
            this.emitter.emit('log', {
                level: 'warn',
                message: 'the FC reports 0 ESCs but entered passthrough anyway; leaving it'
            });
            await this.exitPassthroughImpl();
            return 0;
        }

        this.emitter.emit('log', { level: 'info', message: `passthrough ready, ${count} ESC(s)` });

        if (this.passthroughSettleMs > 0) {
            await this.clock.sleep(this.passthroughSettleMs);
        }

        this.emitter.emit('progress', { phase: 'passthrough', current: 1, total: 1 });
        return count;
    }

    /** Leave passthrough. Safe to call when not in it. */
    exitPassthrough (): Promise<void> {
        return this.exclusive(() => this.exitPassthroughImpl());
    }

    private async exitPassthroughImpl (): Promise<void> {
        if (!this.inPassthrough) {
            return;
        }

        // Every channel the FC reports, not only the ones this session
        // touched. Entering passthrough starves the DShot stream for all of
        // them, and ~2 s in each ESC's unarmed signal-loss watchdog resets it
        // into a bootloader that sits resident on the idle-high line (AM32
        // `Src/faults.c:83-108`) -- whether or not the session ever addressed
        // that channel. Leave one there and the FC's resumed DShot lands in
        // its bootloader, which v17-and-older wedge on; seen on hardware as
        // `get --esc 2` reliably stranding ESCs 1, 3 and 4. Best-effort and
        // per-channel; `rebootEsc` because on Betaflight the 300 ms line hold
        // walks even a desynced bootloader out to the app, and a channel still
        // running its firmware just discards the bytes.
        for (let target = 0; target < this.escCountValue; target += 1) {
            try {
                await this.fourWay.reset(target, { rebootEsc: true });
            } catch (error) {
                this.emitter.emit('log', {
                    level: 'warn',
                    message: `ESC #${target + 1}: cmd_DeviceReset on the way out failed: ${describeError(error)}`
                });
            }
        }

        await this.fourWay.exit();
        this.escsResetAt = this.clock.now();
        // The count belonged to that passthrough session. Keeping it would leave
        // `escCount` reporting channels nobody can address, against what the
        // getter promises.
        this.escCountValue = 0;
        this.setState('connected');
    }

    /**
     * Walk every channel the FC reports and read it.
     *
     * **Never throws because a channel failed** -- that is audit item **B**. It
     * throws only when there is nothing to enumerate: no connection, or
     * passthrough itself refused.
     */
    enumerate (): Promise<EscResult[]> {
        return this.exclusive(() => this.enumerateImpl());
    }

    private async enumerateImpl (): Promise<EscResult[]> {
        this.requireConnected();

        const count = await this.enterPassthroughImpl();
        if (count === 0) {
            return [];
        }

        this.setState('enumerating');
        const results: EscResult[] = [];

        try {
            for (let target = 0; target < count; target += 1) {
                this.emitter.emit('esc', { target, status: 'reading' });
                this.emitter.emit('progress', { phase: 'enumerate', current: target, total: count, target });

                try {
                    const info = await this.readEscImpl(target);
                    results.push({ target, ok: true, info });
                    this.emitter.emit('esc', { target, status: 'ok', info });
                } catch (error) {
                    // Already prefixed with the channel by `readEscImpl`, so
                    // every failure names the ESC it belongs to whether it came
                    // from the init-flash or from a read.
                    const message = describeError(error);
                    results.push({ target, ok: false, error: message });
                    this.emitter.emit('esc', { target, status: 'error', error: message });
                    this.emitter.emit('log', { level: 'error', message });
                }

                if (target < count - 1 && this.interEscDelayMs > 0) {
                    await this.clock.sleep(this.interEscDelayMs);
                }
            }
        } finally {
            if (this.stateValue === 'enumerating') {
                this.setState('passthrough');
            }
        }

        this.emitter.emit('progress', { phase: 'enumerate', current: count, total: count });
        return results;
    }

    /**
     * Select `target`, read its identity and its whole 192-byte EEPROM image.
     *
     * Note what it does *not* do: the app's `getInfo` wrote to the ESC when it
     * saw `BOOT_LOADER_REVISION === 0xFF`, a read with a surprising side effect
     * -- and one that never worked, because the bootloader force-overwrites
     * byte 2 with its own version inside every EEPROM write
     * (AM32-bootloader `main.c:517-525`). Block 6 removes it from the app; there
     * was never a reason to reproduce it here.
     */
    readEsc (target: number): Promise<McuInfo> {
        return this.exclusive(() => this.readEscImpl(target));
    }

    /**
     * Every failure that comes out of here names its channel, and carries
     * `SessionError.target`.
     *
     * Not cosmetic: `EscResult.error` is the only thing block 5 has to show for a
     * failed channel, and without this only the init-flash path said which ESC it
     * meant. A read failure surfaced as a bare
     * `cmd_DeviceRead failed: no complete response within 500ms`.
     */
    private readEscImpl (target: number): Promise<McuInfo> {
        this.requirePassthrough();
        return this.labelled(target, () => this.readEscUnlabelled(target));
    }

    /**
     * `cmd_DeviceInitFlash` plus the MCU variant it implies.
     *
     * Every per-channel operation starts here, because 4-way is stateful: a read
     * or a write acts on whichever channel the last init-flash selected.
     */
    private async selectTarget (target: number): Promise<{ info: McuInfo, mcu: Mcu }> {
        const flash = await this.fourWay.initFlash(target).catch((error: unknown) => {
            throw new SessionError('esc-init', 'did not enter its bootloader', { cause: error, target });
        });

        const info = createMcuInfo(flash.params);

        // The signature decides the EEPROM offset, the page size and the flash
        // layout, so an unrecognised one is not something to carry forward: it
        // would send the very next read to an address invented out of a default.
        try {
            return { info, mcu: new Mcu(info.meta.signature) };
        } catch (error) {
            throw new SessionError(
                'esc-init',
                `unknown MCU signature 0x${info.meta.signature.toString(16).toUpperCase()}`,
                { cause: error, target }
            );
        }
    }

    private async readEscUnlabelled (target: number): Promise<McuInfo> {
        const { info, mcu } = await this.selectTarget(target);
        const eepromOffset = mcu.getEepromOffset();

        const nameBytes = await this.fourWay.readAddress(eepromOffset - FIRMWARE_NAME_BYTES, FIRMWARE_NAME_BYTES);
        const parsedName = parseFirmwareNameRegion(nameBytes);
        if (parsedName.fileName) {
            info.meta.am32.fileName = parsedName.fileName;
            info.meta.am32.mcuType = parsedName.fileName.slice(parsedName.fileName.lastIndexOf('_') + 1);
            info.meta.am32.firmwareVersion = parsedName.firmwareVersion;
        }

        // The bootloader pin code arrives in the init-flash reply, not the EEPROM.
        info.bootloader.input = info.meta.input;

        const buffer = await this.fourWay.readAddress(eepromOffset, EEPROM_SIZE);
        // The ESC's own layout revision, read from the image rather than from the
        // settings object that is about to be built out of it -- passing the
        // latter is what silently disabled version gating before block 1b.
        const layoutRevision = buffer[EepromLayout.LAYOUT_REVISION.offset] ?? 0;
        const context = contextFromImage(buffer);
        info.resolvedSchema = resolveSchema(this.schema, context);
        info.settings = decodeSettings(buffer, layoutRevision, this.schema, context);
        this.logSchema(target, buffer);
        info.settingsBuffer = buffer;

        const [valid, pin] = Mcu.parseBootLoaderPin(info.bootloader.input);
        if (valid) {
            info.bootloader.valid = true;
            info.bootloader.pin = pin;
            info.bootloader.version = (info.settings.BOOT_LOADER_REVISION as number | undefined) ?? 0;
        } else {
            this.emitter.emit('log', {
                level: 'warn',
                message: `ESC #${target + 1}: invalid bootloader pin ${info.bootloader.input}`
            });
        }

        return info;
    }

    private logSchema (target: number, image: Uint8Array): void {
        if (this.schemaLoggedTargets.has(target)) { return; }
        this.schemaLoggedTargets.add(target);
        const context = contextFromImage(image);
        this.emitter.emit('log', { level: 'info', message: `schema ${this.schema.version} sha256=${this.schemaInfo.sha256} (${this.schemaInfo.source}); ESC #${target + 1} layout ${context.layout} fw ${context.firmware}` });
    }

    /** The decoded settings for one channel. See {@link readEsc} for the image. */
    readSettings (target: number): Promise<EscSettings> {
        return this.exclusive(() => this.readEscImpl(target).then(info => info.settings));
    }

    /**
     * Apply `patch` to one channel's settings, preserving every byte it does not
     * name.
     *
     * The outgoing image is built from a **fresh read of the ESC**, not from
     * whatever the caller last saw, and only the layout's named, version-applicable
     * fields are overwritten. That is what keeps the firmware's
     * `reserved_eeprom_3[4]` at 13-16, the live CAN fields at 176-183 and
     * `can.reserved[8]` at 184-191 intact -- audit item **A**. The old encoder
     * started from a `0xFF` fill and routed anything wider than two bytes through
     * a UTF-8 string, which deleted a `can_node` of `0x20` and turned a `filter_hz`
     * of `0xC8` into 253.
     *
     * Reading first costs one 192-byte exchange and buys two things: a patch is a
     * legitimate input (the caller does not have to hold a whole image), and a
     * byte another client moved since the last read is not silently reverted.
     *
     * **It verifies by read-back** unless the caller opts out, exempting exactly
     * one byte: see {@link BOOTLOADER_STAMPED_OFFSET}.
     */
    writeSettings (
        target: number,
        patch: Partial<EscSettings>,
        options: WriteSettingsOptions = {}
    ): Promise<WriteSettingsResult> {
        return this.exclusive(() => this.writeSettingsImpl(target, () => patch, options));
    }

    /**
     * Reset one channel to defaults, preserving its identity.
     *
     * `image` defaults to AM32's own `default_settings[]`, so this needs no
     * network: the CLI and a deployment with no firmware catalog get the same
     * behaviour the web app gets from `/api/eeprom/<board>`. See
     * `eeprom/defaults.ts` for the bytes and their provenance.
     *
     * Six fields are **not** written even though the default image contains them
     * -- the boot byte, the layout revision, the bootloader version, the two
     * firmware-version bytes and the CAN block. Each one is an ESC's identity
     * rather than a tunable, and the reasons are in
     * {@link DEFAULTS_PRESERVED_FIELDS}. The app used to write all of them: the
     * layout revision is the one that mattered, because setting an older ESC's
     * revision to 3 makes the firmware's own migration skip
     * (`AM32/Src/settings.c:23-36`). The boot byte has one exception: an erased
     * page's 0xFF becomes 1, since the reset is what configures it.
     */
    applyDefaults (target: number, options: ApplyDefaultsOptions = {}): Promise<WriteSettingsResult> {
        return this.exclusive(() => this.writeSettingsImpl(
            target,
            (base, escRevision, fileName) => {
                const context = { ...contextFromImage(base), layout: options.layoutRevision ?? escRevision };
                const resolved = resolveSchema(this.schema, context);
                const board = options.image ? null : factoryDefaultsFor(fileName, context.layout);
                const patch = options.image
                    ? decodeSettings(options.image, context.layout, this.schema, context)
                    : boardDefaultSettings(this.schema, context, fileName);
                for (const [alias, field] of Object.entries(resolved.aliases)) {
                    if (isPreservedOnDefaults(field)) { delete patch[alias]; }
                }
                if (resolved.aliases.STARTUP_MELODY) { patch.STARTUP_MELODY ??= [...DEFAULT_STARTUP_MELODY]; }
                this.emitter.emit('log', {
                    level: 'info',
                    message: `ESC #${target + 1}: applying ${options.image
                        ? `${options.image.length} bytes of supplied defaults`
                        : (board ? `${board.product} factory defaults` : 'schema defaults')} as a layout-revision-${context.layout} image`
                });
                return patch;
            },
            { ...options, readFirmwareName: !options.image, configureErasedPage: true }
        ));
    }

    /**
     * `patchFor` is handed the ESC's current image and its layout revision, so a
     * caller that needs either -- `applyDefaults` needs the revision to decode its
     * default image -- does not have to pay for a second read to get it. With
     * `readFirmwareName` it also gets the ESC's firmware name, which picks an ARK
     * board's factory defaults; other writes skip that read.
     */
    private writeSettingsImpl (
        target: number,
        patchFor: (base: Uint8Array, layoutRevision: number, fileName: string | null) => Partial<EscSettings>,
        options: WriteSettingsOptions & { readFirmwareName?: boolean, configureErasedPage?: boolean }
    ): Promise<WriteSettingsResult> {
        this.requirePassthrough();
        const verify = options.verify !== false;

        return this.labelled(target, async () => {
            const { mcu } = await this.selectTarget(target);
            const eepromOffset = mcu.getEepromOffset();

            const fileName = options.readFirmwareName
                ? parseFirmwareNameRegion(await this.fourWay.readAddress(eepromOffset - FIRMWARE_NAME_BYTES, FIRMWARE_NAME_BYTES)).fileName
                : null;
            const base = await this.fourWay.readAddress(eepromOffset, EEPROM_SIZE);
            this.logSchema(target, base);
            const layoutRevision = base[EepromLayout.LAYOUT_REVISION.offset] ?? 0;
            const image = encodeSettings(base, patchFor(base, layoutRevision, fileName), layoutRevision, this.schema, contextFromImage(base));
            // A reset configures the page, so an erased one must stop reading as unconfigured
            // (see `eeprom/page-state`), or the app's blank-page reset would run on every read.
            if (options.configureErasedPage && pageState(image) === 'unconfigured') {
                image[EepromLayout.BOOT_BYTE.offset] = BOOT_BYTE_CONFIGURED;
            }

            if (bytesEqual(image, base)) {
                this.emitter.emit('log', {
                    level: 'info',
                    message: `ESC #${target + 1}: no changed settings to write`
                });
                return {
                    target,
                    changed: false,
                    // The read this was built from is the proof.
                    verified: true,
                    settings: decodeSettings(base, layoutRevision, this.schema, contextFromImage(base)),
                    image: base
                };
            }

            this.emitter.emit('progress', { phase: 'write', current: 0, total: 1, target });
            const written = await this.writeSettingsPage(
                target,
                eepromOffset,
                image,
                `ESC #${target + 1}: the settings page`,
                verify
            );
            this.emitter.emit('progress', { phase: 'write', current: 1, total: 1, target });
            this.emitter.emit('log', {
                level: 'info',
                message: `ESC #${target + 1}: settings written${verify ? ' and verified' : ' (not verified)'}`
            });

            return {
                target,
                changed: true,
                verified: verify,
                settings: decodeSettings(written, layoutRevision, this.schema, contextFromImage(written)),
                image: written
            };
        });
    }

    /**
     * Write the whole 192-byte settings page, and prove it landed.
     *
     * Returns what the ESC actually holds afterwards, which differs from what was
     * sent at byte 2 and nowhere else.
     *
     * **The write has to be the whole struct at the page base. Do not "optimise"
     * it into a partial write.** A write to the page base erases the whole page
     * first (`Mcu/f051/Src/eeprom.c:34-44`), so a 16-byte write at `eepromOffset`
     * succeeds with `ACK_OK` and blanks bytes 16-191 -- the startup melody and the
     * entire CAN block. (A *mid-page* sub-range fails instead, on the bootloader's
     * own memcmp, because flash can only clear bits. The dangerous shape is the one
     * that looks safest.)
     *
     * `cmd_DeviceWriteEEprom` is not an option either: AM32 answers
     * `CMD_PROG_EEPROM` with `brERRORCOMMAND` (`main.c:674-675`), and both host
     * firmwares report that as an error for an ARM target -- ArduPilot's
     * `cmd_DeviceWriteEEprom` takes the `default:` branch for `imARM_BLB` and sets
     * `ACK_D_GENERAL_ERROR` (`AP_BLHeli.cpp:1214`; the ACK_OK-swallowing path at
     * `:1211` is `imATM_BLB` only).
     */
    private async writeSettingsPage (
        target: number,
        eepromOffset: number,
        image: Uint8Array,
        what: string,
        verify: boolean
    ): Promise<Uint8Array> {
        for (let attempt = 1; ; attempt += 1) {
            try {
                return await this.writeAndVerifyRange(eepromOffset, image, {
                    exempt: EEPROM_VERIFY_EXEMPT,
                    what,
                    verify
                });
            } catch (error) {
                if (!(error instanceof RetryablePageFailure)) {
                    throw error;
                }
                if (attempt >= PAGE_WRITE_ATTEMPTS) {
                    throw error.failure;
                }
                if (error.channelLost) {
                    await this.reconnectLostChannel(target, error, what, attempt);
                    continue;
                }
                this.emitter.emit('log', {
                    level: 'warn',
                    message: `${what} did not verify; writing it again ` +
                        `(attempt ${attempt + 1} of ${PAGE_WRITE_ATTEMPTS})`
                });
            }
        }
    }

    /**
     * Bring back a channel that stopped answering mid-write, or give up with
     * the write's own failure.
     *
     * The rewrite the caller is about to do cannot succeed while the
     * bootloader is gone, and the retry traffic itself is what keeps a bounced
     * ESC's application alive -- so this leans on `cmd_DeviceInitFlash`'s
     * quiet-gap ladder, whose silences let the ESC starve back into its
     * bootloader (see `FOUR_WAY_INIT_RETRY_DELAYS_MS`).
     */
    private async reconnectLostChannel (
        target: number,
        error: RetryablePageFailure,
        what: string,
        attempt: number
    ): Promise<void> {
        this.emitter.emit('log', {
            level: 'warn',
            message: `${what}: the channel stopped answering mid-write; re-initialising the channel ` +
                `and rewriting the page (attempt ${attempt + 1} of ${PAGE_WRITE_ATTEMPTS})`
        });
        try {
            await this.fourWay.initFlash(target, CHANNEL_RECOVERY_INIT_RETRIES);
        } catch {
            // The channel did not come back: the original write failure is the
            // one that names what actually went wrong.
            throw error.failure;
        }
    }

    /**
     * Write one range and read it back, or throw.
     *
     * The single place both write paths decide what a failure *means*, because the
     * two ways a write can fail are not distinguishable from the reply:
     *
     *  - **The ESC rejected the write.** That is a non-OK ACK, and it covers two
     *    completely different situations. Either the bootloader's own `memcmp`
     *    failed, so the page is partially programmed with bits that cannot be set
     *    back (`Mcu/f051/Src/eeprom.c:56-62`) and only a re-erase can repair it -- or
     *    the channel has gone away, and the *flight controller* answered
     *    `ACK_D_GENERAL_ERROR` on the ESC's behalf. Both firmwares collapse them to
     *    the same ACK, so **the read-back is the arbiter**: a rejected write is not
     *    treated as fatal, it sends us to look. If the read works, the ESC is alive
     *    and the page is the problem. If the read fails too, the channel is gone and
     *    the write's own error is what the caller wants to see.
     *  - **The ESC accepted a write that did not take effect** -- ArduPilot's leaked
     *    `ACK_OK` (`AP_BLHeli.cpp:928-932`). Nothing but the read-back finds this.
     *
     * With `verify: false` there is no arbiter, so a rejected write stays fatal.
     */
    private async writeAndVerifyRange (
        address: number,
        data: Uint8Array,
        options: { what: string, verify: boolean, exempt?: ReadonlySet<number> }
    ): Promise<Uint8Array> {
        let rejected: unknown = null;

        try {
            await this.fourWay.write(address, data);
        } catch (error) {
            if (!options.verify || !rejectedByEsc(error)) {
                throw error;
            }
            rejected = error;
        }

        if (!options.verify) {
            return data;
        }

        let actual: Uint8Array;
        try {
            actual = await this.fourWay.verifyRange(address, data, {
                exempt: options.exempt,
                what: options.what
            });
        } catch (error) {
            if (isVerifyMismatch(error)) {
                throw new RetryablePageFailure(rejected ?? error);
            }
            // The read failed as well: the channel itself has stopped talking,
            // not just the page. Seen on hardware mid-flash (issue #10) -- the
            // ESC dropped out of its bootloader for one deaf cycle and every
            // remaining exchange came back ACK_D_GENERAL_ERROR. Repairable,
            // but only after a re-init, which is what `channelLost` tells the
            // page loops to do before they rewrite.
            throw new RetryablePageFailure(rejected ?? error, true);
        }

        if (rejected) {
            this.emitter.emit('log', {
                level: 'warn',
                message: `${options.what}: the write was refused but the bytes read back correct ` +
                    `(${describeError(rejected)})`
            });
        }
        return actual;
    }

    /**
     * Flash an Intel HEX firmware image to one channel, then reset it and read it
     * back.
     *
     * The shape, and why each step is where it is:
     *
     *  1. **Check the image against the ESC in front of us**, unless the caller
     *     opted out. The app compared every flash against channel 0's firmware
     *     name; this reads the name off the channel it is about to write, which is
     *     the only one that matters on a mixed board.
     *  2. **Clear EEPROM byte 0, then stream, then set it back to 1.** The
     *     bootloader jumps to the application only when that byte is `0x01` or
     *     `0xFF` (AM32-bootloader `main.c:306-319`, `CHECK_EEPROM_BEFORE_JUMP`
     *     defaults on), so `0x00` means "there is no complete application here".
     *     A flash that dies half way therefore leaves a board that comes up in its
     *     bootloader instead of running half an image. `EscView` renders that
     *     state as "Flash was unsuccessful".
     *  3. **Ascending, page-aligned, 256-byte chunks from the firmware start up to
     *     the EEPROM page.** The bootloader erases a page only when the write
     *     address is page-aligned (`Mcu/f051/Src/eeprom.c:34-44`), so the order is
     *     not a style choice; and the application image genuinely ends where the
     *     EEPROM page begins (`STM32F051K6TX_FLASH.ld:43-46`), with the 32-byte
     *     firmware-name block as its last bytes.
     *  4. **Reset and re-read.** The caller gets the ESC's actual post-flash state
     *     rather than the image it asked for.
     *
     * No timeout is a parameter: the page-write budget comes from `TimeoutPolicy`.
     * The call site that passed 200 ms for an operation the FC budgets ~700 ms for
     * was audit item **C**.
     *
     * Every write is read back and compared (`{ verify: false }` opts out).
     * `cmd_DeviceVerify` cannot do this -- AM32 answers `CMD_VERIFY_FLASH_ARM` with
     * `brERRORCOMMAND` (`main.c:674-675`) -- so it is a read-back, and the retry is
     * at page granularity for the reason in `writeFirmware`.
     */
    flash (target: number, hex: string, options: FlashOptions = {}): Promise<McuInfo> {
        return this.exclusive(() => this.flashImpl(target, hex, options));
    }

    private flashImpl (target: number, hex: string, options: FlashOptions): Promise<McuInfo> {
        this.requirePassthrough();

        return this.labelled(target, async () => {
            const parsed = parseHex(hex);
            if (!parsed || parsed.data.length === 0) {
                throw new SessionError('image', 'not a valid Intel HEX file', { target });
            }

            const { mcu } = await this.selectTarget(target);
            const last = parsed.data[parsed.data.length - 1] as HexData;
            const image = fillImage(parsed, last.address + last.bytes - mcu.getFlashOffset(), mcu.getFlashOffset());
            if (!image) {
                throw new SessionError(
                    'image',
                    `the hex addresses flash this ${mcu.getName()} does not have`,
                    { target }
                );
            }

            const escName = await this.readFirmwareName(mcu);
            if (!options.allowMcuMismatch) {
                this.checkImageMatchesEsc(target, image, mcu, escName);
            }

            const verify = options.verify !== false;
            const eepromOffset = mcu.getEepromOffset();
            const settingsImage = await this.fourWay.readAddress(eepromOffset, EEPROM_SIZE);
            const migration = this.planRampMigration(target, image, eepromOffset, settingsImage, options.packCells, escName);

            await this.writeBootByte(target, eepromOffset, settingsImage, 0x00, verify);
            await this.writeFirmware(target, image, mcu, verify);
            // The closing boot-byte write carries the migrated ramp: the page is
            // rewritten here anyway, and until this write lands the ESC still
            // holds its original layout-3 page, so a flash that dies part way is
            // retried from the original value, never from a migrated one.
            await this.writeBootByte(target, eepromOffset, migration?.page ?? settingsImage, 0x01, verify);
            if (migration) {
                this.emitter.emit('log', {
                    level: 'info',
                    message: `ESC #${target + 1}: ${describeRampMigration(migration.report)}`
                });
            }

            this.emitter.emit('progress', { phase: 'reset', current: 0, total: 1, target });
            await this.fourWay.reset(target);
            this.emitter.emit('progress', { phase: 'reset', current: 1, total: 1, target });
            await this.clock.sleep(Mcu.RESET_DELAY_MS);

            this.emitter.emit('progress', { phase: 'read', current: 0, total: 1, target });
            const info = await this.readEscUnlabelled(target);
            if (migration) {
                info.rampMigration = migration.report;
            }
            this.emitter.emit('progress', { phase: 'read', current: 1, total: 1, target });
            this.emitter.emit('esc', { target, status: 'ok', info });

            return info;
        });
    }

    /**
     * Decide, before anything is written, whether this flash migrates the ramp.
     *
     * The image's layout comes from its `.file_name` tag (`e4`); the page is the
     * one just read off the ESC. A migration that needs a cell count nobody gave
     * is refused here, while the ESC is untouched, rather than flashing firmware
     * that would run the stored ramp up to twice as fast as before.
     */
    private planRampMigration (
        target: number,
        image: Uint8Array,
        eepromOffset: number,
        settingsImage: Uint8Array,
        packCells: number | undefined,
        escName: string | null
    ): { page: Uint8Array, report: RampMigrationReport } | null {
        const nameAt = eepromOffset - FIRMWARE_NAME_BYTES;
        const imageLayout = parseEepromLayoutTag(image.subarray(nameAt, nameAt + FIRMWARE_NAME_BYTES));
        return planRampMigration(settingsImage, imageLayout, packCells, target) ??
            planRampBuildMigration(settingsImage, imageLayout, escName);
    }

    /** The firmware name the ESC holds, or null when none reads back (a fresh or half-flashed board). */
    private async readFirmwareName (mcu: Mcu): Promise<string | null> {
        const nameAt = mcu.getEepromOffset() - FIRMWARE_NAME_BYTES;
        const name = decodeBytesZ(await this.fourWay.readAddress(nameAt, FIRMWARE_NAME_BYTES)).trim();
        return FIRMWARE_NAME_PATTERN.test(name) ? name : null;
    }

    /**
     * Reject a hex built for a different board before anything is written.
     *
     * Both halves of the app's check, against the *target* channel's own name:
     * the MCU suffix (`..._F051`) and the layout prefix (`ARK_4IN1_...`). An ESC
     * whose name does not read back -- a fresh or half-flashed board -- skips the
     * check rather than becoming unflashable, which is what the app did by
     * accident and is the right behaviour on purpose: that board is exactly the
     * one that needs flashing.
     */
    private checkImageMatchesEsc (target: number, image: Uint8Array, mcu: Mcu, escName: string | null): void {
        const nameAt = mcu.getEepromOffset() - FIRMWARE_NAME_BYTES;
        const hexName = decodeBytesZ(image.subarray(nameAt, nameAt + FIRMWARE_NAME_BYTES)).trim();
        if (!FIRMWARE_NAME_PATTERN.test(hexName)) {
            throw new SessionError(
                'image',
                'the hex carries no firmware name at the expected address, so it cannot be checked ' +
                'against this ESC -- it is probably built for another MCU, or too old. ' +
                'Flash it anyway with allowMcuMismatch.',
                { target }
            );
        }

        if (escName === null) {
            this.emitter.emit('log', {
                level: 'warn',
                message: `ESC #${target + 1}: no firmware name to check the hex against; flashing ${hexName}`
            });
            return;
        }

        const escMcuType = escName.slice(escName.lastIndexOf('_') + 1);
        if (!hexName.endsWith(escMcuType)) {
            throw new SessionError(
                'image',
                `invalid MCU type in the hex: the ESC is a ${escMcuType} and the hex is ${hexName}`,
                { target }
            );
        }

        const hexLayout = boardLayoutOf(hexName);
        const escLayout = boardLayoutOf(escName);
        // Upstream's RAMP build is the same board; an ARK32 image converts its ramp (see `planRampBuildMigration`).
        const rampBuildToArk32 = escLayout === UPSTREAM_RAMP_BUILD_LAYOUT && hexLayout === UPSTREAM_RAMP_BUILD_BOARD &&
            (parseEepromLayoutTag(image.subarray(nameAt, nameAt + FIRMWARE_NAME_BYTES)) ?? 0) >= EXACT_RAMP_LAYOUT;
        if (hexLayout !== escLayout && !rampBuildToArk32) {
            throw new SessionError(
                'image',
                `layout does not match: the ESC runs ${escLayout} and the hex is ${hexLayout}`,
                { target }
            );
        }
    }

    /**
     * Rewrite the settings page with byte 0 forced to `value`.
     *
     * Verified like any other settings write, and for a specific reason: if the
     * write that clears byte 0 silently does nothing, the whole safety property of
     * the bracket is gone -- the flash would proceed over a board that still claims
     * to hold a complete application, so a failure part way through would leave it
     * booting half an image instead of its bootloader.
     */
    private async writeBootByte (
        target: number,
        eepromOffset: number,
        settingsImage: Uint8Array,
        value: number,
        verify: boolean
    ): Promise<void> {
        const image = new Uint8Array(settingsImage);
        image[EepromLayout.BOOT_BYTE.offset] = value;
        await this.writeSettingsPage(
            target,
            eepromOffset,
            image,
            `ESC #${target + 1}: the boot byte (0x${value.toString(16).padStart(2, '0')})`,
            verify
        );
    }

    /**
     * Stream the application region, one 1024-byte page at a time in 256-byte
     * chunks, reading each chunk back before moving on.
     *
     * The bounds are derived from the MCU variant rather than the app's hardcoded
     * pages 4..0x40. The floor matters: `firmware_start` is 0x1000 on the F051 and
     * the ARM64K part but 0x4000 on the NXP one, and writing below the
     * bootloader's `APPLICATION_ADDRESS` is refused outright
     * (AM32-bootloader `main.c:443-446`). The ceiling matters more: the app's
     * 0x40 was the *end of flash*, so a hex whose records reached that far would
     * have taken the settings page with it. The application image ends where the
     * EEPROM page begins.
     *
     * **The retry granularity is the page, not the chunk, and that is the whole
     * reason this loop is shaped the way it is.** Flash can only clear bits, and a
     * page is erased only by a write to its base
     * (`AM32-bootloader/Mcu/f051/Src/eeprom.c:34-44`) -- so re-sending one 256-byte
     * chunk into a page that has already been programmed cannot repair it, and will
     * usually fail the bootloader's own memcmp instead. Restarting at the page base
     * re-erases and reprograms, which is exactly what AM32's own bootloader updater
     * does: `off = page_base; continue;` bounded by `BL_MAX_PAGE_ATTEMPTS`
     * (`AM32/Src/bootloader_update.c:79-116`, the reason spelled out at `:99-104`).
     * Block 5 shipped the chunk-level retry the link gives for free and recorded
     * that it was not the firmware's model; this is the model.
     */
    private async writeFirmware (target: number, image: Uint8Array, mcu: Mcu, verify: boolean): Promise<void> {
        const begin = mcu.getFirmwareStart();
        const end = Math.min(image.length, mcu.getEepromOffset());
        const total = Math.max(0, end - begin);
        const pageSize = mcu.getPageSize();

        this.emitter.emit('progress', { phase: 'flash', current: 0, total, target });
        if (total === 0) {
            this.emitter.emit('log', {
                level: 'warn',
                message: `ESC #${target + 1}: the hex contains nothing above the firmware start; nothing written`
            });
            return;
        }

        // A bar that goes backwards is the usual symptom of a miscounted page
        // loop, so a page being written a second time pauses it rather than
        // rewinding it.
        let highWater = 0;

        for (let pageBase = begin; pageBase < end; pageBase += pageSize) {
            const pageEnd = Math.min(pageBase + pageSize, end);

            for (let attempt = 1; ; attempt += 1) {
                try {
                    for (let address = pageBase; address < pageEnd;) {
                        const chunk = this.flashChunk(image, address, pageEnd);
                        await this.writeAndVerifyRange(address, chunk, {
                            what: `ESC #${target + 1}: the page at 0x${pageBase.toString(16).toUpperCase()}`,
                            verify
                        });
                        address += chunk.length;

                        const done = Math.min(total, address - begin);
                        if (done > highWater) {
                            highWater = done;
                            this.emitter.emit('progress', { phase: 'flash', current: done, total, target });
                        }
                    }
                    break;
                } catch (error) {
                    if (!(error instanceof RetryablePageFailure)) {
                        throw error;
                    }
                    if (attempt >= PAGE_WRITE_ATTEMPTS) {
                        throw error.failure;
                    }
                    if (error.channelLost) {
                        await this.reconnectLostChannel(
                            target,
                            error,
                            `ESC #${target + 1}: the page at 0x${pageBase.toString(16).toUpperCase()}`,
                            attempt
                        );
                        continue;
                    }
                    this.emitter.emit('log', {
                        level: 'warn',
                        message: `ESC #${target + 1}: the page at 0x${pageBase.toString(16).toUpperCase()} ` +
                            'did not verify; re-writing it from its base ' +
                            `(attempt ${attempt + 1} of ${PAGE_WRITE_ATTEMPTS})`
                    });
                }
            }
        }
    }

    /**
     * One chunk of the image at `address`, never past `limit`, always an even
     * number of bytes.
     *
     * `save_flash_nolib` refuses an odd length outright, because it programs
     * halfwords (`Mcu/f051/Src/eeprom.c:20-22`) -- and it refuses it *after* an
     * aligned write has already erased the page, so the failure mode is an ESC
     * whose last page is blank. A real AM32 build ends on the 32-byte firmware-name
     * block so its image length is even; a hand-built or mis-linked hex need not
     * be. The pad byte is `0xFF`, which programs no bits and reads back from erased
     * flash unchanged, so it costs nothing and verifies.
     *
     * The pad can never spill into the settings page: `address` is always even (it
     * starts at a page base and advances by even lengths), so an odd length means
     * an odd `limit`, and every page boundary and the EEPROM offset itself are
     * even.
     */
    private flashChunk (image: Uint8Array, address: number, limit: number): Uint8Array {
        const stop = Math.min(address + FLASH_CHUNK_BYTES, limit);
        const chunk = image.subarray(address, stop);
        if (chunk.length % 2 === 0) {
            return chunk;
        }
        const padded = new Uint8Array(chunk.length + 1).fill(0xFF);
        padded.set(chunk);
        return padded;
    }

    /** `cmd_DeviceReset` -- leave the bootloader and run the application again. */
    reset (target: number): Promise<void> {
        return this.exclusive(() => this.resetImpl(target));
    }

    private async resetImpl (target: number): Promise<void> {
        this.requirePassthrough();
        this.emitter.emit('progress', { phase: 'reset', current: 0, total: 1, target });
        // The user-facing "leave the bootloader" -- rebootEsc so it works even
        // on a bootloader whose serial parser is past talking to (see
        // FourWaySession.reset). The mid-flash reset deliberately does not use
        // it: its read-back re-connects immediately and verifies itself.
        await this.fourWay.reset(target, { rebootEsc: true });
        this.emitter.emit('progress', { phase: 'reset', current: 1, total: 1, target });
    }

    // ---- motor test --------------------------------------------------------

    /**
     * Drive the motors from the host: leave passthrough, wait for the ESCs to
     * boot and arm, then resend every channel's throttle until
     * {@link endMotorTest}. Resolves once throttle is accepted, locked.
     *
     * An ESC only spins while running its firmware, and the settings flow
     * leaves every ESC in its bootloader; `exitPassthrough` resets them, and
     * this waits out their boot. Arming is disabled on the FC for the duration,
     * because Betaflight keeps `motor_disarmed[]` across an arm and disarm
     * (mixer.c:486-490), so a craft armed mid-test would resume the test's
     * throttle the moment it disarmed.
     */
    startMotorTest (): Promise<void> {
        // Taken now, so an end requested while this waits its turn cancels it.
        const run = this.motorTest.run;
        return this.exclusive(() => this.startMotorTestImpl(run));
    }

    private async startMotorTestImpl (run: number): Promise<void> {
        this.requireConnected();
        const fc = this.fcInfo as FcInfo;
        if (this.motorTest.active) {
            return;
        }
        if (!fc.quirks.mspMotorTestVariantIds.includes(fc.variantId)) {
            throw new SessionError('motor-test', motorTestRefusal(fc));
        }
        if (fc.motorCount === 0) {
            throw new SessionError('motor-test', 'the flight controller reports no motors');
        }

        if (this.inPassthrough) {
            await this.exitPassthroughImpl();
        }
        await this.requireMotorStopIsMinimum();
        if (this.motorTest.run !== run) {
            return;
        }

        // Set first: a lost reply can still mean the FC disabled arming.
        this.armingDisabled = true;
        await this.msp.request(MSP_COMMANDS.MSP_SET_ARMING_DISABLED, Uint8Array.of(1)).catch((error: unknown) => {
            throw new SessionError('motor-test', `the flight controller would not disable arming: ${describeError(error)}`, { cause: error });
        });
        if (this.motorTest.run !== run) {
            await this.reenableArming();
            return;
        }

        this.setState('motor-test');
        const begun = this.motorTest.begin(fc.motorCount);
        this.emitter.emit('log', { level: 'info', message: `motor test started on ${fc.motorCount} motor(s)` });
        await this.awaitEscsArmed(begun);
    }

    /**
     * Refuse Betaflight's 3D feature. With it on, `MSP_SET_MOTOR` 1000 is full
     * reverse and 1500 is stop (dshot.c:89-96), so the stop this test sends
     * would spin every motor.
     */
    private async requireMotorStopIsMinimum (): Promise<void> {
        const frame = await this.msp.request(MSP_COMMANDS.MSP_FEATURE_CONFIG).catch((error: unknown) => {
            throw new SessionError('motor-test', `could not read the flight controller's features: ${describeError(error)}`, { cause: error });
        });
        const features = ((frame.payload[0] ?? 0) | ((frame.payload[1] ?? 0) << 8) |
            ((frame.payload[2] ?? 0) << 16) | ((frame.payload[3] ?? 0) << 24)) >>> 0;
        if (features & BETAFLIGHT_FEATURE_3D) {
            throw new SessionError(
                'motor-test',
                'the flight controller has 3D mode on, where the lowest motor value is full reverse; ' +
                'turn the 3D feature off to use the motor test'
            );
        }
    }

    /**
     * Sit out what is left of the ESCs' boot, sending stopped motors, then
     * accept throttle. Returns quietly if the test was ended meanwhile.
     */
    private async awaitEscsArmed (run: number): Promise<void> {
        const remaining = this.escsResetAt + this.escArmMs - this.clock.now();
        if (remaining > 0) {
            this.emitter.emit('log', { level: 'info', message: `waiting ${remaining}ms for the ESCs to boot and arm` });
            await this.motorTest.wait(remaining, run);
        }
        if (this.motorTest.isCurrent(run)) {
            this.motorTest.ready();
        }
    }

    /** Accept throttle. Only once the motor test is ready; any stop relocks. */
    unlockMotors (): void {
        this.motorTest.unlock();
    }

    /** Every motor to zero, sent now, and relock. Safe to call at any time. */
    stopMotors (): void {
        this.motorTest.stop();
    }

    /** Zero-based channel `target`, which is FC motor output `target + 1`. */
    setMotorThrottle (target: number, throttle: number): void {
        this.motorTest.setThrottle(target, throttle);
    }

    setAllMotorThrottle (throttle: number): void {
        this.motorTest.setAllThrottle(throttle);
    }

    /**
     * Stop the motors, confirm the FC took the stop, stop sending, and
     * re-enable arming. Throttle is refused and the motors are stopped before
     * this waits on anything already queued. Throws if the stop was never
     * acknowledged.
     */
    endMotorTest (): Promise<void> {
        this.motorTest.halt();
        return this.exclusive(() => this.endMotorTestImpl());
    }

    private async endMotorTestImpl (): Promise<void> {
        let failure: unknown;
        const ending = this.motorTest.active;
        if (ending) {
            await this.motorTest.end({ sendStop: !this.inPassthrough }).catch((error: unknown) => {
                failure = error;
            });
        }
        await this.reenableArming();
        if (this.stateValue === 'motor-test') {
            this.setState('connected');
        }
        if (ending) {
            this.emitter.emit('log', { level: 'info', message: 'motor test ended' });
        }
        if (failure !== undefined) {
            throw failure;
        }
    }

    private async reenableArming (): Promise<void> {
        if (this.armingDisabled && !this.inPassthrough) {
            await this.msp.tryRequest(MSP_COMMANDS.MSP_SET_ARMING_DISABLED, Uint8Array.of(0), 1);
            this.armingDisabled = false;
        }
    }

    /**
     * Flip one ESC's `MOTOR_DIRECTION` without leaving the motor test: stop the
     * motors, write the setting over 4-way, reset the ESCs, and come back
     * ready and locked.
     */
    reverseMotorDirection (target: number): Promise<WriteSettingsResult> {
        // Taken now, so an end queued behind this call cancels it rather than
        // waiting out a whole passthrough round trip.
        const run = this.motorTest.run;
        try {
            this.motorTest.prepareReverse(target);
        } catch (error) {
            return Promise.reject(error);
        }
        return this.exclusive(() => this.reverseMotorDirectionImpl(target, run));
    }

    private async reverseMotorDirectionImpl (target: number, run: number): Promise<WriteSettingsResult> {
        if (!this.motorTest.isCurrent(run)) {
            throw new SessionError('motor-test', 'the motor test ended before the reverse could start');
        }

        await this.motorTest.suspend();
        if (!this.motorTest.isCurrent(run)) {
            throw new SessionError('motor-test', 'the motor test ended before the reverse could start');
        }
        this.setState('connected');

        let result: WriteSettingsResult | undefined;
        let failure: unknown;
        try {
            const count = await this.enterPassthroughImpl();
            if (target >= count) {
                throw new SessionError('motor-test', `ESC ${target + 1} is not one of the ${count} the FC passes through`);
            }
            result = await this.writeSettingsImpl(target, (base, layoutRevision) => {
                const current = decodeSettings(base, layoutRevision, this.schema, contextFromImage(base)).MOTOR_DIRECTION;
                if (typeof current !== 'number') {
                    throw new SessionError('esc-command', 'this ESC has no MOTOR_DIRECTION setting', { target });
                }
                // The firmware reverses only on exactly 1 (ARK32 `Src/main.c:320`).
                return { MOTOR_DIRECTION: current === 1 ? 0 : 1 };
            }, {});
            this.emitter.emit('log', {
                level: 'info',
                message: `ESC #${target + 1}: direction ${result.settings.MOTOR_DIRECTION === 1 ? 'reversed' : 'normal'}`
            });
        } catch (error) {
            failure = error;
        }

        if (this.inPassthrough) {
            await this.exitPassthroughImpl().catch((error: unknown) => {
                failure ??= error;
            });
        }

        if (this.inPassthrough) {
            // Stuck in 4-way: no MSP, so no motor test until a start leaves it.
            await this.motorTest.end({ sendStop: false });
        } else if (this.motorTest.isCurrent(run)) {
            this.setState('motor-test');
            this.motorTest.resume();
            await this.awaitEscsArmed(run);
        }

        if (failure !== undefined) {
            throw failure;
        }
        return result as WriteSettingsResult;
    }

    /**
     * Leave passthrough if we are in it, stop listening, and close the port.
     *
     * Terminal: a disconnected session cannot be reconnected, because the link's
     * RX subscription is gone with it. Build a new one.
     */
    /**
     * Free a PX4 board's USB port for the ESC configuration server: set
     * `SYS_USB_AUTO=1` over MAVLink and reboot it (`fc/mavlink.ts`). The answer to
     * a connect that failed with {@link SessionError.px4UsbInMavlink}. The port
     * drops with the reboot, so this ends the session; connect again with a new
     * one once the port is back.
     */
    setUpPx4Passthrough (): Promise<void> {
        return this.exclusive(async () => {
            this.requireMspAvailable('set up PX4');
            if (!this.transport.isOpen) {
                await this.transport.open({ baudRate: this.baudRate });
            }
            try {
                await setUpPx4UsbForPassthrough(this.transport, {
                    clock: this.clock,
                    log: message => this.emitter.emit('log', { level: 'info', message: `PX4: ${message}` })
                });
            } catch (error) {
                throw new SessionError('fc-detect', `could not set PX4 up for ESC passthrough: ${describeError(error)}`, { cause: error });
            } finally {
                await this.disconnectImpl();
            }
        });
    }

    disconnect (): Promise<void> {
        this.motorTest.halt();
        return this.exclusive(() => this.disconnectImpl());
    }

    private async disconnectImpl (): Promise<void> {
        if (this.stateValue === 'disconnected') {
            return;
        }

        await this.endMotorTestImpl().catch(() => undefined);

        if (this.inPassthrough) {
            await this.exitPassthroughImpl().catch((error: unknown) => {
                this.emitter.emit('log', {
                    level: 'warn',
                    message: `could not leave passthrough cleanly: ${describeError(error)}`
                });
            });
            await this.reenableArming();
        }

        this.link.dispose();
        await this.transport.close().catch((error: unknown) => {
            this.emitter.emit('log', {
                level: 'warn',
                message: `could not close the port: ${describeError(error)}`
            });
        });

        this.fcInfo = null;
        this.escCountValue = 0;
        this.setState('disconnected');
    }

    // ---- internals ---------------------------------------------------------

    /**
     * Reopen a transport that closed during connect, within the connect's
     * budget. A transport closes itself on a fatal read error, and polling a
     * closed one for the rest of the idle window only delays the failure.
     */
    private async reopenIfClosed (): Promise<void> {
        if (this.transport.isOpen) {
            return;
        }
        if (this.reopensLeft <= 0) {
            throw new SessionError('transport', 'the port closed again after it was reopened');
        }
        this.reopensLeft -= 1;
        this.emitter.emit('log', { level: 'warn', message: 'the port closed during connect; reopening it' });

        try {
            await this.transport.open({ baudRate: this.baudRate });
        } catch (error) {
            throw new SessionError('transport', `the port closed and could not be reopened: ${describeError(error)}`, {
                cause: error
            });
        }
    }

    /**
     * Run `work` after every operation queued before it, in call order.
     *
     * The same promise-chain shape `Link` uses one layer down, and for the same
     * reason: overlapping callers become impossible rather than unlikely. The
     * chain is `.catch`ed after each link so a rejected operation cannot wedge
     * the queue -- that is the other half of "always settles".
     *
     * Public methods take this; the `*Impl` methods they delegate to do not, so
     * `enumerate` can call `enterPassthroughImpl` without deadlocking on a lock
     * it already holds.
     */
    private exclusive<T> (work: () => Promise<T>): Promise<T> {
        const result = this.tail.then(work);
        this.tail = result.then(() => undefined, () => undefined);
        return result;
    }

    /**
     * Run `work` and make sure anything it throws says which ESC it belonged to.
     *
     * Not cosmetic: `EscResult.error` is the only thing a client has to show for a
     * failed channel, and before this only the init-flash path named one. A read
     * failure surfaced as a bare
     * `cmd_DeviceRead failed: no complete response within 500ms`.
     *
     * The reason and the ACK are carried up from the innermost `SessionError`,
     * because `Link.request` wraps whatever `validate` throws in a `LinkError` --
     * so `esc-read` for a short reply as against `esc-command` for a refused ACK
     * is one or two levels down. Flattening that loses exactly the information
     * the session exists to keep.
     */
    private async labelled<T> (target: number, work: () => Promise<T>): Promise<T> {
        try {
            return await work();
        } catch (error) {
            const inner = causedBySessionError(error);
            throw new SessionError(
                inner?.reason ?? 'esc-command',
                `ESC #${target + 1}: ${describeError(error)}`,
                { cause: error, target, ack: inner?.ack }
            );
        }
    }

    private setState (state: SessionState): void {
        if (state === this.stateValue) {
            return;
        }
        const previous = this.stateValue;
        this.stateValue = state;
        this.emitter.emit('state', { state, previous });
    }

    private requireConnected (): void {
        if (!this.fcInfo) {
            throw new SessionError('not-connected', 'call connect() first');
        }
    }

    /**
     * Refuse to put an MSP frame on the wire while the FC is in passthrough.
     *
     * Betaflight discards it unanswered, so the caller just waits out a timeout.
     * ArduPilot is worse: the `$` drops it out of 4-way and calls `serial_end()`
     * (AP_BLHeli.cpp:1242-1246), so the MSP reply *arrives* and every ESC is
     * quietly disconnected -- the failure then surfaces on some later 4-way
     * command, a long way from its cause. This is the API enforcing a rule
     * rather than documenting one.
     */
    private requireMspAvailable (what: string): void {
        if (!this.inPassthrough) {
            return;
        }
        const behaviour = this.fcInfo?.quirks.mspInPassthrough ?? 'ignored';
        throw new SessionError(
            'passthrough',
            `${what}: MSP is not available in 4-way passthrough (this FC ${
                behaviour === 'exits-passthrough'
                    ? 'would silently leave passthrough and disconnect every ESC'
                    : 'discards the frame unanswered'
            }). Call exitPassthrough() first.`
        );
    }

    private requirePassthrough (): void {
        if (!this.inPassthrough) {
            throw new SessionError(
                'passthrough',
                'not in 4-way passthrough; call enterPassthrough() or enumerate() first'
            );
        }
    }
}

/**
 * Re-exported so a caller that only imports `am32-core/session` still has the
 * clocks, the quirk records and the types it needs. Block 5's
 * `no-restricted-imports` rule makes this the only door into the core from a
 * Vue component, so everything a component legitimately needs has to come
 * through it.
 */
export { VirtualClock, createSystemClock };
export {
    ARDUPILOT_QUIRKS,
    BETAFLIGHT_QUIRKS,
    GENERIC_QUIRKS,
    quirksForFcVariantId,
    quirksForVariant
} from './fc/quirks';
export type { Clock, McuInfo, Transport };
export type { EscSettings, McuSettings } from './eeprom/layout';
export type { FcVariant } from './link/timeout-policy';
