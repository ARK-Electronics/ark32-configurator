/**
 * What the settings commands put in the patch -- and, for `write`, what they
 * deliberately leave out.
 *
 * The end-to-end suite in `run.test.ts` builds a fresh simulated rig per command,
 * so it can prove a write *succeeded* but never that a byte the file carried did
 * not land. This file holds the rig across the write and reads the simulated
 * EEPROM afterwards, which is the only place the six dropped fields can actually
 * be observed. That distinction cost a vacuous test on the first pass: a `write`
 * followed by a second `write` on a new rig asserted nothing at all.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EEPROM_SIZE, EepromLayout } from 'am32-core/eeprom/layout';
import { DEFAULTS_PRESERVED_FIELDS } from 'am32-core/eeprom/defaults';
import { Am32Session } from 'am32-core/session';
import { SimEsc } from 'am32-sim/esc';
import { createSimHarness } from 'am32-sim/harness';
import { parseArgs, type GlobalOptions } from '../args';
import { Reporter } from '../report';
import { createSimRig, driveVirtualClock } from '../sim';
import type { CliEnv } from '../env';
import { commandEnumerate } from './info';
import { commandDefaults, commandSet, commandWrite, imagePatch, parseAssignment, validateSettingsImage, type Assignment } from './settings';

const FIXTURE = new Uint8Array(readFileSync(new URL('../../fixtures/fixture.bin', import.meta.url)));

/** The values `fixture.bin` plants in the six fields a write must not carry. */
const FIXTURE_HOSTILE = {
    BOOT_BYTE: 0x00,
    LAYOUT_REVISION: 0x02,
    BOOT_LOADER_REVISION: 0x63,
    MAIN_REVISION: 0x09,
    SUB_REVISION: 0x63
};

/** What the simulated ESC holds before anything is written. */
const SIM_ESC = {
    BOOT_BYTE: 0x01,
    LAYOUT_REVISION: 3,
    BOOT_LOADER_REVISION: 18,
    MAIN_REVISION: 3,
    SUB_REVISION: 0,
    CAN_BLOCK: [32, 1, 1, 10, 1, 200, 0, 1],
    TIMING_ADVANCE: 8
};

function globalsFor (argv: string[]): GlobalOptions {
    const parsed = parseArgs(argv);
    if (parsed.kind !== 'args') {
        throw new Error('the test\'s own command line does not parse');
    }
    return parsed.globals;
}

function silentReporter (globals: GlobalOptions): { reporter: Reporter, stderr: () => string } {
    let stderr = '';
    const env = {
        stdout: () => {},
        stderr: (text: string) => {
            stderr += text;
        }
    } as unknown as CliEnv;
    return { reporter: new Reporter(env, globals), stderr: () => stderr };
}

/** A simulated rig in passthrough, with the session the CLI would have built. */
async function rig (argv: string[]) {
    const globals = globalsFor(argv);
    const sim = createSimRig(globals);
    await sim.harness.open();

    const session = new Am32Session({ transport: sim.harness.transport, clock: sim.clock });
    const drive = <T>(work: () => Promise<T>): Promise<T> => driveVirtualClock(sim.clock, work());

    await drive(() => session.connect());
    const escCount = await drive(() => session.enterPassthrough());

    return { ...sim, session, escCount, drive, esc: sim.harness.escs[0] as SimEsc };
}

// ---- imagePatch -------------------------------------------------------------

describe('imagePatch', () => {
    it('drops every field in DEFAULTS_PRESERVED_FIELDS', () => {
        const patch = imagePatch(FIXTURE, 3);

        for (const field of DEFAULTS_PRESERVED_FIELDS) {
            expect(patch[field]).toBeUndefined();
        }
        // All six, not just the CAN block -- which is the one difference from the
        // web app's `applySettings`. See the comment on `imagePatch`.
        expect(DEFAULTS_PRESERVED_FIELDS).toHaveLength(6);
    });

    it('keeps every tunable the file carries', () => {
        const patch = imagePatch(FIXTURE, 3);

        expect(patch.TIMING_ADVANCE).toBe(26);
        expect(patch.MOTOR_POLES).toBe(14);
        expect(Array.isArray(patch.STARTUP_MELODY)).toBe(true);
        expect((patch.STARTUP_MELODY as number[]).slice(0, 8)).toEqual([128, 64, 32, 16, 8, 4, 2, 1]);
    });

    it('decodes with the revision it is given, not a fixed one', () => {
        // The eight fields at 0x05-0x0C are revision-3 only. Block 6 found the app
        // clamping this number to 2 while the server clamped it to 3; the CLI takes
        // it from the ESC.
        expect(imagePatch(FIXTURE, 3).MAX_RAMP).toBeDefined();
        expect(imagePatch(FIXTURE, 2).MAX_RAMP).toBeUndefined();
    });
});

// ---- validateSettingsImage --------------------------------------------------

describe('validateSettingsImage', () => {
    it('accepts anything from one byte to a full page', () => {
        expect(validateSettingsImage(new Uint8Array(1), 'f.bin')).toBeNull();
        expect(validateSettingsImage(new Uint8Array(48), 'f.bin')).toBeNull();
        expect(validateSettingsImage(new Uint8Array(EEPROM_SIZE), 'f.bin')).toBeNull();
    });

    it('rejects an empty file and anything over a page', () => {
        expect(validateSettingsImage(new Uint8Array(0), 'f.bin')).toContain('is empty');
        expect(validateSettingsImage(new Uint8Array(EEPROM_SIZE + 1), 'f.bin')).toContain('at most 192');
    });
});

// ---- parseAssignment --------------------------------------------------------

describe('parseAssignment', () => {
    it('parses a single-byte field', () => {
        expect(parseAssignment('TIMING_ADVANCE=16')).toEqual({ key: 'TIMING_ADVANCE', value: 16 });
    });

    it('parses a byte list for a multi-byte field', () => {
        expect(parseAssignment('CAN_SETTINGS=32,1,1,10')).toEqual({
            key: 'CAN_SETTINGS',
            value: [32, 1, 1, 10]
        });
    });

    it('rejects a value that does not fit in a byte, or a field', () => {
        expect(parseAssignment('TIMING_ADVANCE=256')).toContain('does not fit in a byte');
        expect(parseAssignment('TIMING_ADVANCE=1,2')).toContain('is one byte');
        expect(parseAssignment('CAN_SETTINGS=' + Array(17).fill('1').join(','))).toContain('is 16 bytes');
    });

    it('rejects an unknown field and a missing =', () => {
        expect(parseAssignment('NOPE=1')).toContain("unknown setting 'NOPE'");
        expect(parseAssignment('TIMING_ADVANCE')).toContain('needs KEY=VALUE');
        expect(parseAssignment('=16')).toContain('needs KEY=VALUE');
    });

    it('refuses BOOT_LOADER_REVISION and cites the firmware', () => {
        const message = parseAssignment('BOOT_LOADER_REVISION=5');
        expect(message).toContain('cannot be written');
        expect(message).toContain('main.c:517-525');
    });
});

// ---- commandWrite, against the simulated EEPROM -----------------------------

describe('commandWrite: what reaches the ESC', () => {
    it('writes the tunables and leaves all six identity fields exactly as they were', async () => {
        const h = await rig(['--sim', '--escs', '1', 'write', '--esc', '1', '-i', 'fixture.bin']);
        const { reporter } = silentReporter(globalsFor(['--sim', 'enumerate']));

        const outcome = await h.drive(() => commandWrite(h.session, [0], h.escCount, FIXTURE, true, reporter));
        expect(outcome.exitCode).toBe(0);

        const after = h.esc.eeprom;

        // The tunable the fixture exists to change.
        expect(after[EepromLayout.TIMING_ADVANCE.offset]).toBe(26);
        expect(after[EepromLayout.TIMING_ADVANCE.offset]).not.toBe(SIM_ESC.TIMING_ADVANCE);

        // ...and every one of the six the file must not carry. The fixture plants a
        // hostile value in each, so `toBe(the ESC's own value)` is a real assertion
        // rather than "the byte happened to already match".
        expect(after[EepromLayout.BOOT_BYTE.offset]).toBe(SIM_ESC.BOOT_BYTE);
        expect(after[EepromLayout.BOOT_BYTE.offset]).not.toBe(FIXTURE_HOSTILE.BOOT_BYTE);
        expect(after[EepromLayout.LAYOUT_REVISION.offset]).toBe(SIM_ESC.LAYOUT_REVISION);
        expect(after[EepromLayout.BOOT_LOADER_REVISION.offset]).toBe(SIM_ESC.BOOT_LOADER_REVISION);
        expect(after[EepromLayout.MAIN_REVISION.offset]).toBe(SIM_ESC.MAIN_REVISION);
        expect(after[EepromLayout.SUB_REVISION.offset]).toBe(SIM_ESC.SUB_REVISION);
        expect(Array.from(after.slice(176, 184))).toEqual(SIM_ESC.CAN_BLOCK);

        // Audit item A's other half: bytes the layout does not name at all.
        expect(Array.from(after.slice(13, 17))).toEqual([0xDE, 0xAD, 0xBE, 0xEF]);

        // The melody the file *does* carry, so the drop is selective rather than
        // "multi-byte fields are skipped".
        expect(Array.from(after.slice(0x30, 0x38))).toEqual([128, 64, 32, 16, 8, 4, 2, 1]);
    });

    it('would have written the boot byte if the drop were removed', async () => {
        // The mutation this test exists for, stated as a positive: `set` names the
        // field explicitly, and that path *does* write it. So the byte is reachable,
        // and `write` not writing it is a decision rather than an accident.
        const h = await rig(['--sim', '--escs', '1', 'write', '--esc', '1', '-i', 'fixture.bin']);
        const { reporter } = silentReporter(globalsFor(['--sim', 'enumerate']));

        await h.drive(() => h.session.writeSettings(0, { BOOT_BYTE: 0x00 }, { verify: true }));
        expect(h.esc.eeprom[EepromLayout.BOOT_BYTE.offset]).toBe(0x00);

        // ...and a `write` from the fixture on top of that does not restore it,
        // because it does not touch the byte in either direction.
        await h.drive(() => commandWrite(h.session, [0], h.escCount, FIXTURE, true, reporter));
        expect(h.esc.eeprom[EepromLayout.BOOT_BYTE.offset]).toBe(0x00);
    });

    it('reports a channel that could not be written without throwing', async () => {
        const h = await rig([
            '--sim', '--escs', '2', '--fault', 'esc2=unresponsive', 'write', '--esc', 'all', '-i', 'f.bin'
        ]);
        const { reporter } = silentReporter(globalsFor(['--sim', 'enumerate']));

        const outcome = await h.drive(() => commandWrite(h.session, 'all', h.escCount, FIXTURE, true, reporter));

        expect(outcome.exitCode).toBe(1);
        expect(outcome.lines[0]).toContain('applied and verified');
        expect(outcome.lines[1]).toContain('FAILED');
    });
});

describe('commandDefaults: what reaches the ESC', () => {
    it('resets the tunables and keeps the CAN block and the boot byte', async () => {
        const h = await rig(['--sim', '--escs', '1', 'defaults', '--esc', '1']);
        const { reporter } = silentReporter(globalsFor(['--sim', 'enumerate']));

        const outcome = await h.drive(() => commandDefaults(h.session, [0], h.escCount, true, reporter));
        expect(outcome.exitCode).toBe(0);

        const after = h.esc.eeprom;
        // AM32's own default_settings[] value at 0x17, so this needed no network.
        expect(after[EepromLayout.TIMING_ADVANCE.offset]).toBe(26);
        expect(after[EepromLayout.BOOT_BYTE.offset]).toBe(SIM_ESC.BOOT_BYTE);
        expect(after[EepromLayout.LAYOUT_REVISION.offset]).toBe(SIM_ESC.LAYOUT_REVISION);
        expect(Array.from(after.slice(176, 184))).toEqual(SIM_ESC.CAN_BLOCK);
        // `apply defaults` has always cleared the melody: tune[0] == 0xFF is the
        // "no melody" marker.
        expect(after[0x30]).toBe(0xFF);
    });

    it('marks an erased page configured, so it stops reading as blank', async () => {
        const h = await rig(['--sim', '--escs', '1', 'defaults', '--esc', '1']);
        const { reporter } = silentReporter(globalsFor(['--sim', 'enumerate']));
        h.esc.poke(h.esc.eepromOffset + EepromLayout.BOOT_BYTE.offset, [0xFF]);

        const outcome = await h.drive(() => commandDefaults(h.session, [0], h.escCount, true, reporter));

        expect(outcome.exitCode).toBe(0);
        expect(h.esc.eeprom[EepromLayout.BOOT_BYTE.offset]).toBe(0x01);
    });

    it('leaves the boot byte of an unfinished flash alone, so the bootloader still holds the ESC', async () => {
        const h = await rig(['--sim', '--escs', '1', 'defaults', '--esc', '1']);
        const { reporter } = silentReporter(globalsFor(['--sim', 'enumerate']));
        h.esc.poke(h.esc.eepromOffset + EepromLayout.BOOT_BYTE.offset, [0x00]);

        await h.drive(() => commandDefaults(h.session, [0], h.escCount, true, reporter));

        expect(h.esc.eeprom[EepromLayout.BOOT_BYTE.offset]).toBe(0x00);
    });
});

describe('commandSet: values the ESC\'s schema does not allow', () => {
    const assignment = (operand: string): Assignment => {
        const parsed = parseAssignment(operand);
        expect(parsed).not.toBeTypeOf('string');
        return parsed as Assignment;
    };

    it('refuses an enum value outside its list and writes nothing', async () => {
        const h = await rig(['--sim', '--escs', '1', 'set', '--esc', '1', 'BRAKE_ON_STOP=127']);
        const { reporter } = silentReporter(globalsFor(['--sim', 'enumerate']));
        const before = h.esc.eeprom;

        const outcome = await h.drive(() => commandSet(h.session, [0], h.escCount, [assignment('BRAKE_ON_STOP=127')], true, reporter));

        expect(outcome.exitCode).not.toBe(0);
        expect(outcome.lines.join('\n')).toMatch(/BRAKE_ON_STOP=127 is not one of 0 \(Off\)/);
        expect(Array.from(h.esc.eeprom)).toEqual(Array.from(before));
    });

    it('refuses the whole write when one value is out of range', async () => {
        const h = await rig(['--sim', '--escs', '1', 'set', '--esc', '1', 'BEEP_VOLUME=3', 'TIMING_ADVANCE=127']);
        const { reporter } = silentReporter(globalsFor(['--sim', 'enumerate']));
        const before = h.esc.eeprom;

        const outcome = await h.drive(() => commandSet(h.session, [0], h.escCount, [assignment('BEEP_VOLUME=3'), assignment('TIMING_ADVANCE=127')], true, reporter));

        expect(outcome.exitCode).not.toBe(0);
        expect(outcome.lines.join('\n')).toMatch(/TIMING_ADVANCE=127 is outside 10-42/);
        expect(Array.from(h.esc.eeprom)).toEqual(Array.from(before));
    });

    it('writes in-range values and a limit\'s disabled value', async () => {
        const h = await rig(['--sim', '--escs', '1', 'set', '--esc', '1', 'TIMING_ADVANCE=20', 'TEMPERATURE_LIMIT=255']);
        const { reporter } = silentReporter(globalsFor(['--sim', 'enumerate']));

        const outcome = await h.drive(() => commandSet(h.session, [0], h.escCount, [assignment('TIMING_ADVANCE=20'), assignment('TEMPERATURE_LIMIT=255')], true, reporter));

        expect(outcome.exitCode).toBe(0);
        expect(h.esc.eeprom[EepromLayout.TIMING_ADVANCE.offset]).toBe(20);
        expect(h.esc.eeprom[EepromLayout.TEMPERATURE_LIMIT.offset]).toBe(255);
    });
});

describe('commandEnumerate: ESCs that read back but need attention', () => {
    it('says an unfinished flash needs flashing again and a blank page needs defaults', async () => {
        const h = await rig(['--sim', '--escs', '3', 'enumerate']);
        const [, unfinished, blank] = h.harness.escs as SimEsc[];
        unfinished!.poke(unfinished!.eepromOffset + EepromLayout.BOOT_BYTE.offset, [0x00]);
        blank!.poke(blank!.eepromOffset + EepromLayout.BOOT_BYTE.offset, [0xFF]);

        const results = await h.drive(() => h.session.enumerate());
        const outcome = commandEnumerate(h.session.fc!, h.escCount, results);
        const text = outcome.lines.join('\n');

        expect(text).not.toMatch(/ESC #1 [^\n]*\n\s+(firmware|settings)/);
        expect(text).toMatch(/ESC #2 [^\n]*\n\s+firmware incomplete/);
        expect(text).toMatch(/ESC #3 [^\n]*\n\s+settings blank/);
        expect(outcome.data).toMatchObject({ escs: [{ pageState: 'ok' }, { pageState: 'unfinished-flash' }, { pageState: 'unconfigured' }] });
    });
});

describe('commandWrite: whose layout revision decodes the file', () => {
    it('uses the ESC\'s own revision, so no field the ESC has is silently dropped', async () => {
        // Block 6's bug in the shape a CLI can reproduce -- but only in one
        // direction, and getting that right took a mutation to find out.
        //
        // The revision here decides which fields `decodeSettings` pulls **out of the
        // file**. It cannot cause a wrong field to be written: `writeSettings` calls
        // `encodeSettings` with the revision read off the ESC's own image, so a
        // field the ESC does not have is dropped there whatever the patch contains.
        // Passing *too high* a revision is therefore harmless -- hard-coding 3 leaves
        // this suite green, which is correct rather than a hole.
        //
        // Passing too *low* a revision is the real failure: the eight fields at
        // 0x05-0x0C are revision-3 only, so decoding a revision-3 ESC's file at
        // revision 2 silently omits all eight and the user's configuration is applied
        // minus a third of its tunables, with `changed: true` and no warning.
        const esc = new SimEsc({ layoutRevision: 3 });
        const globals = globalsFor(['--sim', '--escs', '1', 'write', '--esc', '1', '-i', 'fixture.bin']);
        const sim = createSimHarness({ profile: 'ardupilot', escs: [esc] });
        await sim.transport.open({ baudRate: 115200 });
        const session = new Am32Session({ transport: sim.transport, clock: sim.clock });
        const drive = <T>(work: () => Promise<T>): Promise<T> => driveVirtualClock(sim.clock, work());
        await drive(() => session.connect());
        const escCount = await drive(() => session.enterPassthrough());
        const { reporter } = silentReporter(globals);

        const outcome = await drive(() => commandWrite(session, [0], escCount, FIXTURE, true, reporter));
        expect(outcome.exitCode).toBe(0);

        const after = esc.eeprom;
        expect(after[EepromLayout.TIMING_ADVANCE.offset]).toBe(26);

        // Every revision-3-only field the fixture carries must have landed. The
        // fixture's values at 0x05-0x0C come from AM32's own default_settings[], and
        // none of them is what a fresh SimEsc holds there (0x00), so each assertion
        // distinguishes "written" from "already that value".
        for (const field of [
            'MAX_RAMP', 'MINIMUM_DUTY_CYCLE', 'ABSOLUTE_VOLTAGE_CUTOFF', 'CURRENT_P'
        ] as const) {
            const at = EepromLayout[field].offset;
            expect(after[at], field).toBe(FIXTURE[at]);
            expect(after[at], `${field} is indistinguishable from the ESC's own value`).not.toBe(0x00);
        }
    });

    it('and a revision-2 ESC is not given fields it does not have', async () => {
        // The other direction, which the *core* enforces rather than this file:
        // `encodeSettings` skips a field the ESC's revision excludes. Asserted here
        // anyway, because it is the property a caller depends on and it is one layer
        // away from the code that provides it.
        const esc = new SimEsc({ layoutRevision: 2 });
        const before = esc.eeprom;
        const globals = globalsFor(['--sim', '--escs', '1', 'write', '--esc', '1', '-i', 'fixture.bin']);
        const sim = createSimHarness({ profile: 'ardupilot', escs: [esc] });
        await sim.transport.open({ baudRate: 115200 });
        const session = new Am32Session({ transport: sim.transport, clock: sim.clock });
        const drive = <T>(work: () => Promise<T>): Promise<T> => driveVirtualClock(sim.clock, work());
        await drive(() => session.connect());
        const escCount = await drive(() => session.enterPassthrough());
        const { reporter } = silentReporter(globals);

        await drive(() => commandWrite(session, [0], escCount, FIXTURE, true, reporter));

        const after = esc.eeprom;
        expect(after[EepromLayout.TIMING_ADVANCE.offset]).toBe(26);
        for (const field of ['MAX_RAMP', 'CURRENT_P', 'ACTIVE_BRAKE_POWER'] as const) {
            const at = EepromLayout[field].offset;
            expect(after[at], field).toBe(before[at]);
        }
        expect(after[EepromLayout.LAYOUT_REVISION.offset]).toBe(2);
    });
});

describe('commandWrite: a file saved from layout-3 ARK firmware', () => {
    /** A full page as 32.0 saved it: layout 3, ramp 2.0, timing changed so the write has work. */
    const arkLayout3File = (): Uint8Array => {
        const file = new Uint8Array(FIXTURE);
        file[EepromLayout.LAYOUT_REVISION.offset] = 3;
        file[EepromLayout.MAIN_REVISION.offset] = 32;
        file[EepromLayout.MAX_RAMP.offset] = 20;
        return file;
    };

    const rigWith = async (layoutRevision: number) => {
        const esc = new SimEsc({ layoutRevision, firmwareVersion: [32, 3] });
        const globals = globalsFor(['--sim', '--escs', '1', 'write', '--esc', '1', '-i', 'fixture.bin']);
        const sim = createSimHarness({ profile: 'betaflight', escs: [esc] });
        await sim.transport.open({ baudRate: 115200 });
        const session = new Am32Session({ transport: sim.transport, clock: sim.clock });
        const drive = <T>(work: () => Promise<T>): Promise<T> => driveVirtualClock(sim.clock, work());
        await drive(() => session.connect());
        const escCount = await drive(() => session.enterPassthrough());
        return { esc, session, escCount, drive, reporter: silentReporter(globals).reporter };
    };

    it('converts the ramp to what it flew on a layout-4 ESC', async () => {
        const h = await rigWith(4);

        const outcome = await h.drive(() => commandWrite(h.session, [0], h.escCount, arkLayout3File(), true, h.reporter, 6));

        expect(outcome.exitCode).toBe(0);
        expect(h.esc.eeprom[EepromLayout.MAX_RAMP.offset]).toBe(10);
        expect(h.esc.eeprom[EepromLayout.LAYOUT_REVISION.offset]).toBe(4);
        expect(outcome.lines.join('\n')).toContain('ramp 2.0 -> 1.0 %/ms');
    });

    it('reports no conversion on an ESC the converted file leaves unchanged', async () => {
        const h = await rigWith(4);
        await h.drive(() => commandWrite(h.session, [0], h.escCount, arkLayout3File(), true, h.reporter, 6));

        const again = await h.drive(() => commandWrite(h.session, [0], h.escCount, arkLayout3File(), true, h.reporter, 6));

        expect(again.exitCode).toBe(0);
        expect(again.lines.join('\n')).toContain('unchanged');
        expect(again.lines.join('\n')).not.toContain('ramp 2.0 -> 1.0');
        expect(again.data).toMatchObject({ escs: [{ changed: false, rampMigration: { from: 20, to: 10 } }] });
    });

    it('refuses without --cells and writes nothing', async () => {
        const h = await rigWith(4);
        const before = h.esc.eeprom;

        const outcome = await h.drive(() => commandWrite(h.session, [0], h.escCount, arkLayout3File(), true, h.reporter));

        expect(outcome.exitCode).not.toBe(0);
        expect(Array.from(h.esc.eeprom)).toEqual(Array.from(before));
    });

    it('copies the ramp unchanged to a layout-3 ESC, which scales it as before', async () => {
        const h = await rigWith(3);

        const outcome = await h.drive(() => commandWrite(h.session, [0], h.escCount, arkLayout3File(), true, h.reporter));

        expect(outcome.exitCode).toBe(0);
        expect(h.esc.eeprom[EepromLayout.MAX_RAMP.offset]).toBe(20);
    });
});
