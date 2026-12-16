/**
 * The app's entire protocol client.
 *
 * Block 5's job in issue #3: the Nuxt app becomes a thin client of `Am32Session`.
 * This file is the whole of "thin" -- it owns the session for the lifetime of a
 * connection, mirrors its four event channels into the pinia stores, and turns
 * each button into one session call plus a toast. Everything it deleted
 * (`src/communication/{serial,msp,four_way,commands.queue}.ts`) was a second
 * protocol stack that only the browser ran, which is exactly what the plan exists
 * to remove: the `ark32-cli` in block 7 drives the same session, so the two paths
 * cannot diverge.
 *
 * Three rules for anything added here:
 *
 *  1. **No protocol logic.** No frames, no timeouts, no retries, no `Link`. If
 *     you find yourself needing a millisecond number or a `FOUR_WAY_*` constant,
 *     it belongs in `am32-core`. The `no-restricted-imports` rule in
 *     `.eslintrc.json` enforces the framing/link half of this.
 *  2. **No `if (variant === 'ardupilot')`.** FC differences live in
 *     `am32-core/fc/quirks.ts`. The app does not know which flight controller it
 *     is talking to, beyond displaying the name.
 *  3. **Store writes go through the event mirror**, so the CLI's `-v` output and
 *     the UI are showing the same run. A store field the session cannot produce
 *     is a store field that will drift.
 */

import { decode } from 'am32-core/eeprom/codec';
import { describeRampMigration, planRampMigration, type RampMigrationReport } from 'am32-core/eeprom/ramp-migration';
import { portableSettingsPatch, schemaForEsc } from '~/utils/schema-settings';
import { refreshUiSchema } from '~/utils/load-ui-schema';
import {
    Am32Session,
    SessionError,
    type EscResult,
    type EscSettings,
    type FlashOptions,
    type ProgressEvent
} from 'am32-core/session';
import type { EscData } from 'am32-core/mcu';
import { WebSerialTransport } from 'am32-web';

/**
 * The live session, its store subscriptions, and the operation in flight.
 *
 * A holder rather than three bare `let`s so the closures below always see the
 * current values. There is deliberately at most one session: a `SerialPort` can be
 * opened once, and two sessions over one port would each have their own mutex,
 * which is the race `Am32Session`'s own `exclusive()` exists to prevent.
 *
 * `operation` is the second half of that. `Am32Session` serialises what reaches
 * the wire, but a UI operation is more than its exchanges -- it clears `escData`,
 * marks cards, sets progress fields -- and two of those interleaving corrupts the
 * *store* even though the wire stays orderly. Two Connect clicks used to leave an
 * orphaned open port that only a page reload recovered from; a Read during a Save
 * used to truncate the save loop silently, because the loop re-read
 * `escStore.escData.length` after the read had emptied it.
 */
const live: {
    session: Am32Session | null
    /** `session.on()` unsubscribe handles, so a dead session stops writing. */
    off: (() => void)[]
    /** Settles when the operation in flight finishes. Null when idle. */
    operation: Promise<void> | null
} = { session: null, off: [], operation: null };

/** What the flash modal shows while each phase runs. */
const PHASE_LABELS: Record<ProgressEvent['phase'], string> = {
    connect: 'Connecting',
    passthrough: 'Passthrough',
    enumerate: 'Reading ESCs',
    read: 'Read ESC',
    reset: 'Resetting',
    write: 'Saving',
    // `progressIsIntermediate` in SerialDevice.vue keys the determinate progress
    // bar off this exact label, because this is the only phase that counts bytes.
    flash: 'Writing'
};

/** Phases that belong to one channel's long operation, so the modal can lock. */
const PER_TARGET_PHASES: ProgressEvent['phase'][] = ['flash', 'reset', 'read'];

export const useEscSession = () => {
    const serialStore = useSerialStore();
    const escStore = useEscStore();
    const motorStore = useMotorStore();
    const logStore = useLogStore();
    const toast = useToast();

    const message = (error: unknown): string =>
        (error instanceof Error ? error.message : String(error));

    /** Log it, toast it, and hand the text back for the caller's own message. */
    const surface = (title: string, error: unknown): string => {
        const text = message(error);
        logStore.logError(text);
        toast.add({ title, color: 'red', description: text });
        return text;
    };

    const requireSession = (): Am32Session => {
        if (!live.session) {
            throw new SessionError('not-connected', 'not connected to a flight controller');
        }
        return live.session;
    };

    /** Grow `escData` so `target` is addressable, then hand that entry back. */
    const escEntry = (target: number): EscData => {
        while (escStore.escData.length <= target) {
            escStore.escData.push({ isLoading: false, isError: false } as EscData);
        }
        return escStore.escData[target];
    };

    const mirror = (session: Am32Session) => {
        live.off = [];

        live.off.push(session.on('log', (event) => {
            if (event.level === 'error') {
                logStore.logError(event.message);
            } else if (event.level === 'warn') {
                logStore.logWarning(event.message);
            } else {
                logStore.log(event.message);
            }
        }));

        // The store's two connection flags are derived from the session's state
        // rather than set by hand at each call site, which is what kept them
        // disagreeing with the wire before: `isFourWay` was set true *before*
        // MSP_SET_PASSTHROUGH was known to have worked.
        live.off.push(session.on('state', (event) => {
            serialStore.hasConnection = ['connected', 'passthrough', 'enumerating', 'motor-test'].includes(event.state);
            serialStore.isFourWay = event.state === 'passthrough' || event.state === 'enumerating';
        }));

        live.off.push(session.on('esc', (event) => {
            const entry = escEntry(event.target);
            entry.isLoading = event.status === 'reading';
            entry.isError = event.status === 'error';
            if (event.info) {
                entry.data = event.info;
            }
        }));

        live.off.push(session.on('motors', (status) => {
            motorStore.status = status;
        }));

        live.off.push(session.on('progress', (event) => {
            escStore.step = PHASE_LABELS[event.phase];
            if (event.phase === 'flash') {
                escStore.totalBytes = event.total;
                escStore.bytesWritten = event.current;
            }
            if (event.target !== undefined && PER_TARGET_PHASES.includes(event.phase)) {
                escStore.activeTarget = event.target;
            }
        }));
    };

    /** Stop a session writing to the stores, and forget its subscriptions. */
    const unmirror = () => {
        for (const off of live.off) {
            off();
        }
        live.off = [];
    };

    /**
     * Run one UI operation, or refuse it if another is already running.
     *
     * The same promise-chain shape `Am32Session` and `Link` use further down, and
     * for the same reason: overlapping callers become impossible rather than
     * unlikely. `escStore.isBusy` is the store mirror of it, so the buttons are
     * disabled rather than relying on the user not double-clicking.
     *
     * The clean-up handler is registered on `work()`'s promise **before** the
     * caller's `await` is, so the flag is already clear when the caller resumes --
     * otherwise `startFlash`'s re-read straight after a flash would refuse itself.
     */
    const exclusive = <T>(what: string, work: () => Promise<T>, refused: () => T): Promise<T> => {
        if (live.operation) {
            toast.add({
                title: 'Busy',
                color: 'orange',
                description: `Another operation is still running; ${what} was not started.`
            });
            return Promise.resolve(refused());
        }

        escStore.isBusy = true;
        const attempt = work();
        const finish = () => {
            live.operation = null;
            escStore.isBusy = false;
        };
        live.operation = attempt.then(finish, finish);
        return attempt;
    };

    /**
     * Open `port` and identify the flight controller.
     *
     * The session opens the transport itself, probes MSP immediately and only
     * waits out ArduPilot's MAVLink window if it has to -- the 4.5 s the app used
     * to pay on every connect, Betaflight included, was audit item **H**.
     * `pickPort` opens the browser's port chooser, for the toast that sends the
     * pilot to an ArduPilot board's other USB port.
     */
    const connect = (port: SerialPort, baudRate: number, pickPort?: () => unknown): Promise<boolean> =>
        exclusive('the connect', () => connectImpl(port, baudRate, pickPort), () => false);

    const connectImpl = async (port: SerialPort, baudRate: number, pickPort?: () => unknown): Promise<boolean> => {
        await disconnect({ quiet: true });

        const transport = new WebSerialTransport(port, {
            log: logStore.log,
            onError: (error: Error) => logStore.logError(`Serial read failed: ${error.message}`)
        });
        // The session opens the transport itself, so the baud rate the user picked
        // has to reach it here rather than at an `open()` call site.
        const schemaInfo = await refreshUiSchema();
        const session = new Am32Session({ transport, baudRate, schemaInfo });
        mirror(session);
        live.session = session;

        try {
            serialStore.fc = await session.connect();
            return true;
        } catch (error) {
            // Leaving the port open would make every retry fail with "already in
            // use" until the tab is reloaded, so the failed session has to let go
            // of it before we drop the reference.
            await session.disconnect().catch(() => undefined);

            // Only clear the holder if it is still ours. Belt and braces next to
            // `exclusive()`: clearing it unconditionally is how a second connect
            // could orphan a *working* first one -- open port, live read loop,
            // `hasConnection` true, and nothing holding the session, so not even
            // Disconnect could close it.
            if (live.session === session) {
                live.session = null;
                unmirror();
                serialStore.$reset();
            }

            if (error instanceof SessionError && error.px4UsbInMavlink) {
                logStore.logError(message(error));
                toast.add({
                    id: `px4-usb-${Date.now()}`,
                    title: 'PX4 is talking MAVLink on USB',
                    color: 'orange',
                    timeout: 0,
                    description: 'PX4 hears the configurator only when its USB port is set to auto-detect ' +
                        '(SYS_USB_AUTO=1) and nothing else has used the port since power-up. Set it up sets the ' +
                        'parameter, which stays set, and reboots the flight controller.',
                    actions: [{ label: 'Set it up', click: () => setUpPx4(port, baudRate) }]
                });
            } else if (error instanceof SessionError && error.ardupilotMavlinkOnly) {
                logStore.logError(message(error));
                toast.add({
                    id: `ardupilot-port-${Date.now()}`,
                    title: 'ArduPilot isn\'t passing through to the ESCs on this port',
                    color: 'orange',
                    timeout: 0,
                    description: 'ArduPilot boards show up as two serial ports with the same name, and only the ' +
                        'first passes through to the ESCs, so pick the other one and Connect. If that fails too, ' +
                        'set SERVO_BLH_AUTO to 1 in your ground station and reboot the flight controller.',
                    // The toast sits over the port controls, so the way out has to be on it.
                    ...(pickPort ? { actions: [{ label: 'Pick another port', click: () => pickPort() }] } : {})
                });
            } else if (error instanceof SessionError && error.reason === 'transport') {
                surface('Error', error);
                toast.add({
                    icon: 'i-material-symbols-mimo-disconnect-outline',
                    title: 'Error',
                    color: 'red',
                    description: 'Port already in use, please free device and try again!'
                });
            } else {
                surface('Could not talk to the flight controller', error);
            }
            return false;
        }
    };

    /**
     * Set a PX4 board's USB port to auto-detect and reboot it, on a session of its
     * own: the connect that found the port talking MAVLink has already let go of it.
     */
    const setUpPx4 = (port: SerialPort, baudRate: number): Promise<boolean> =>
        exclusive('the PX4 setup', async () => {
            await disconnect({ quiet: true });
            const session = new Am32Session({
                transport: new WebSerialTransport(port, { log: logStore.log }),
                baudRate
            });
            mirror(session);
            try {
                await session.setUpPx4Passthrough();
                toast.add({
                    id: `px4-setup-${Date.now()}`,
                    title: 'PX4 set up for ESC passthrough',
                    color: 'green',
                    description: 'The flight controller is rebooting. Connect again once its port is back, in about 10 seconds.'
                });
                return true;
            } catch (error) {
                surface('Could not set PX4 up', error);
                return false;
            } finally {
                unmirror();
            }
        }, () => false);

    /**
     * Leave passthrough, close the port and clear the stores. Safe to repeat.
     *
     * Deliberately **not** behind `exclusive()`: it is the escape hatch, and the
     * session serialises the exit behind whatever is in flight anyway.
     */
    const disconnect = async (options: { quiet?: boolean } = {}): Promise<void> => {
        const session = live.session;
        live.session = null;

        if (session) {
            await session.disconnect().catch((error: unknown) => {
                logStore.logError(`Disconnect: ${message(error)}`);
            });
            // After the await, not before: `disconnect()` emits the final `state`
            // event and that is the one a client most needs. It is also why
            // `SessionEmitter.clear()` is not called by the session itself -- see
            // block 4's note.
            unmirror();
        }

        serialStore.$reset();
        escStore.$reset();
        motorStore.$reset();

        if (session && !options.quiet) {
            logStore.log('Connection to device closed');
        }
    };

    /** In 4-way passthrough, entering it if we are not there yet. */
    const ensurePassthrough = async (session: Am32Session): Promise<void> => {
        if (!session.inPassthrough) {
            await session.enterPassthrough();
        }
        escStore.expectedCount = session.escCount;
    };

    /**
     * Read every channel the FC reports.
     *
     * Per-channel results, never an exception for a channel that failed: that is
     * audit item **B**, where one dead ESC threw a `TypeError` out of the click
     * handler and took the other three with it. The store is filled by the
     * session's `esc` events as it goes, so the cards update per channel.
     */
    const readAll = (): Promise<EscResult[]> =>
        exclusive('the read', readAllImpl, () => []);

    const readAllImpl = async (): Promise<EscResult[]> => {
        escStore.escData = [];
        escStore.isLoading = true;

        try {
            // Inside the try, not above it: a click that arrives in the gap
            // between a disconnect and the store catching up would otherwise
            // throw straight out of the handler as an unhandled rejection.
            const session = requireSession();
            const results = await session.enumerate();
            escStore.expectedCount = session.escCount;

            const failed = results.filter(result => !result.ok);
            if (failed.length > 0) {
                toast.add({
                    title: 'Warning',
                    color: 'orange',
                    description: `${failed.length} of ${results.length} ESCs did not respond`
                });
            }
            return results;
        } catch (error) {
            surface('Could not read the ESCs', error);
            return [];
        } finally {
            escStore.isLoading = false;
            escStore.step = '';
        }
    };

    /**
     * Write every ESC whose settings the user has edited.
     *
     * One channel failing marks that card and carries on, for the same reason
     * `enumerate` does: a four-ESC board with one bad channel is a normal state,
     * not an exception.
     */
    const saveDirtySettings = (): Promise<boolean> =>
        exclusive('the save', saveDirtySettingsImpl, () => false);

    const saveDirtySettingsImpl = async (): Promise<boolean> => {
        escStore.isSaving = true;
        let allWritten = true;

        try {
            const session = requireSession();
            await ensurePassthrough(session);

            // Snapshot the work list. Re-reading `escStore.escData.length` each
            // iteration meant anything that emptied the array mid-save silently
            // truncated the loop -- the remaining ESCs were never written and
            // nothing reported it. `exclusive()` stops that from happening at all
            // now; this makes the loop robust rather than merely unreachable.
            const dirty = escStore.escData
                .map((entry, target) => ({ entry, target }))
                .filter(({ entry }) => !entry.isError && entry.data?.settingsDirty);

            for (const { entry, target } of dirty) {
                try {
                    const result = await session.writeSettings(target, entry.data.settings);
                    // The image the session sent, which is what a later write
                    // starts from. Byte 2 is the one exception -- the bootloader
                    // stamps its own version over it inside every EEPROM write.
                    entry.data.settingsBuffer = result.image;
                    entry.data.settings = result.settings;
                    entry.data.settingsDirty = false;
                } catch (error) {
                    entry.isError = true;
                    allWritten = false;
                    surface('Save failed', error);
                }
            }
        } catch (error) {
            surface('Save failed', error);
            allWritten = false;
        } finally {
            escStore.isSaving = false;
            escStore.step = '';
        }

        return allWritten;
    };

    /**
     * Decode an uploaded image per target, or stage a raw settings patch, then write.
     *
     * Preserved and read-only fields are dropped on the way in. CAN bytes are per-ESC identity
     * -- `can_node` and `esc_index` among them -- not a tunable, and the
     * configurator has no editor for them. Copying one ESC's saved config onto all
     * four would otherwise give an ARK DroneCAN board four ESCs with the same node
     * ID. `writeSettings` leaves a field the patch omits exactly as the ESC had it,
     * so dropping it here is the whole fix, and `downloadEscConfig` still saves all
     * 192 bytes so nothing is lost from the file.
     *
     * A file saved from layout-3 ARK firmware gets the flash's ramp migration on
     * a layout-4 ESC, which needs `packCells`. Every patch is built before any is
     * staged, so a file that cannot be migrated leaves every ESC as it was.
     */
    const applySettings = async (
        settings: EscSettings | Uint8Array,
        escNumbers: number[],
        options: { packCells?: number } = {}
    ): Promise<boolean> => {
        const stages: (() => void)[] = [];
        let migration: RampMigrationReport | undefined;
        try {
            for (const n of escNumbers) {
                const data = escStore.escData[n - 1]?.data;
                if (!data) {
                    continue;
                }
                const resolved = schemaForEsc(data);
                let patch = settings as EscSettings;
                if (settings instanceof Uint8Array) {
                    const migrated = planRampMigration(settings, data.settings.LAYOUT_REVISION as number, options.packCells, n - 1);
                    migration ??= migrated?.report;
                    patch = decode(migrated?.page ?? settings, requireSession().schema, resolved.context);
                }
                const portable = portableSettingsPatch(patch, resolved);
                stages.push(() => {
                    data.settings = { ...data.settings, ...portable };
                    data.settingsDirty = true;
                });
            }
        } catch (error) {
            surface('Could not apply the config', error);
            return false;
        }
        stages.forEach(stage => stage());

        const saved = await saveDirtySettings();
        if (saved && migration) {
            // Own id: Nuxt UI drops a toast added in the same millisecond as another.
            toast.add({
                id: `ramp-migration-${Date.now()}`,
                title: 'Ramp setting converted',
                color: 'blue',
                timeout: 0,
                description: describeRampMigration(migration)
            });
        }
        return saved;
    };

    /**
     * Reset the given one-based ESC numbers to defaults.
     *
     * `image` is the catalog's per-board default `.bin` when the app could fetch
     * one; with no image the session applies AM32's own built-in defaults, so this
     * works on a deployment with no firmware catalog. Either way the *policy* --
     * which fields a reset writes, and the six it must not -- lives in
     * `Am32Session.applyDefaults`, so the CLI cannot drift from the app. The app
     * used to decode the file here and stage every decoded field, boot byte and
     * layout revision included.
     */
    const applyDefaults = (escNumbers: number[], image?: Uint8Array): Promise<boolean> =>
        exclusive('applying defaults', () => applyDefaultsImpl(escNumbers, image), () => false);

    const applyDefaultsImpl = async (escNumbers: number[], image?: Uint8Array): Promise<boolean> => {
        escStore.isSaving = true;
        let allWritten = true;

        try {
            const session = requireSession();
            await ensurePassthrough(session);

            for (const n of escNumbers) {
                const target = n - 1;
                try {
                    const result = await session.applyDefaults(target, image ? { image } : {});
                    const entry = escStore.escData[target];
                    if (entry?.data) {
                        entry.data.settingsBuffer = result.image;
                        entry.data.settings = result.settings;
                        entry.data.settingsDirty = false;
                    }
                } catch (error) {
                    const entry = escStore.escData[target];
                    if (entry) {
                        entry.isError = true;
                    }
                    allWritten = false;
                    surface('Apply defaults failed', error);
                }
            }
        } catch (error) {
            surface('Apply defaults failed', error);
            allWritten = false;
        } finally {
            escStore.isSaving = false;
            escStore.step = '';
        }

        return allWritten;
    };

    /**
     * Flash `hex` to each of `targets` in turn.
     *
     * The `finally` is audit item **G**'s other half. `startFlash` had no
     * try/catch, so a rejection left `escStore.activeTarget > -1` -- which drives
     * `:prevent-close` on the flash modal, wedging the dialog open with no error
     * shown and no way out but a reload. Clearing the progress state here rather
     * than in the component makes it an invariant of the operation ("nothing is in
     * flight") instead of one call site's manners.
     */
    const flashTargets = (
        hex: string,
        targets: number[],
        options: FlashOptions = {}
    ): Promise<boolean> =>
        exclusive('the flash', () => flashTargetsImpl(hex, targets, options), () => false);

    const flashTargetsImpl = async (
        hex: string,
        targets: number[],
        options: FlashOptions
    ): Promise<boolean> => {
        try {
            const session = requireSession();
            await ensurePassthrough(session);

            for (const target of targets) {
                escStore.activeTarget = target;
                // The session clears the boot byte, streams the image, sets the
                // boot byte back, resets the ESC and re-reads it. A failure part
                // way leaves a board that comes up in its bootloader rather than
                // one running half an image.
                const info = await session.flash(target, hex, options);
                const entry = escEntry(target);
                entry.data = info;
                entry.isError = false;
                entry.isLoading = false;
            }
            return true;
        } catch (error) {
            surface('Flash failed', error);
            return false;
        } finally {
            escStore.activeTarget = -1;
            escStore.step = '';
            escStore.bytesWritten = 0;
            escStore.totalBytes = 0;
        }
    };

    /**
     * Back into 4-way after the motor test, so the settings view has its ESCs.
     * Only when there are ESCs on screen to show; otherwise Read does it.
     */
    const resumePassthrough = (): Promise<void> =>
        exclusive('entering passthrough', async () => {
            try {
                const session = requireSession();
                if (escStore.count > 0 && !session.inPassthrough) {
                    await ensurePassthrough(session);
                }
            } catch (error) {
                surface('Could not re-enter passthrough', error);
            } finally {
                escStore.step = '';
            }
        }, () => undefined);

    /**
     * Leave passthrough and wait for the ESCs to arm. Resolves with the reason
     * the session refused, or null.
     */
    const startMotorTest = (): Promise<string | null> =>
        exclusive('the motor test', async () => {
            try {
                await requireSession().startMotorTest();
                return null;
            } catch (error) {
                logStore.logError(message(error));
                return message(error);
            }
        }, () => 'another operation is still running');

    /**
     * Stop the motors and leave motor-test mode. Not behind `exclusive()`, like
     * `disconnect`: it is how the page lets go, whatever else is running.
     */
    const endMotorTest = async (): Promise<void> => {
        await live.session?.endMotorTest().catch((error: unknown) => {
            surface('The motors may still be turning', error);
        });
    };

    /** Every motor to zero and relock. Synchronous, and never refused. */
    const stopMotors = (): void => {
        live.session?.stopMotors();
    };

    /** A session refusal here means the UI raced a stop; log it, do not toast. */
    const motorCall = (call: (session: Am32Session) => void): boolean => {
        try {
            call(requireSession());
            return true;
        } catch (error) {
            logStore.logWarning(message(error));
            return false;
        }
    };

    const unlockMotors = (): boolean => motorCall(session => session.unlockMotors());
    const setMotorThrottle = (target: number, throttle: number): boolean =>
        motorCall(session => session.setMotorThrottle(target, throttle));
    const setAllMotorThrottle = (throttle: number): boolean =>
        motorCall(session => session.setAllMotorThrottle(throttle));

    /**
     * Flip one ESC's direction and come back to the motor test, locked. The
     * ESC's card on the settings page follows, without losing unsaved edits.
     */
    const reverseMotorDirection = (target: number): Promise<boolean> =>
        exclusive(`reversing ESC ${target + 1}`, async () => {
            try {
                const result = await requireSession().reverseMotorDirection(target);
                const entry = escStore.escData[target];
                if (entry?.data) {
                    entry.data.settingsBuffer = result.image;
                    if (entry.data.settingsDirty) {
                        entry.data.settings.MOTOR_DIRECTION = result.settings.MOTOR_DIRECTION;
                    } else {
                        entry.data.settings = result.settings;
                    }
                }
                toast.add({ title: `ESC ${target + 1} reversed`, color: 'green' });
                return true;
            } catch (error) {
                surface(`Could not reverse ESC ${target + 1}`, error);
                return false;
            } finally {
                escStore.step = '';
            }
        }, () => false);

    return {
        connect,
        setUpPx4,
        disconnect,
        resumePassthrough,
        startMotorTest,
        endMotorTest,
        stopMotors,
        unlockMotors,
        setMotorThrottle,
        setAllMotorThrottle,
        reverseMotorDirection,
        readAll,
        saveDirtySettings,
        applySettings,
        applyDefaults,
        flashTargets,
        get isConnected () {
            return live.session !== null;
        }
    };
};
