/**
 * The two write paths the Nuxt app needs from the session, end to end against a
 * simulated FC and its ESCs: `writeSettings` and `flash`.
 *
 * **Why these live in block 5 at all.** Block 4 deliberately left `writeSettings`
 * and `flash` out of `Am32Session` ("absent, not stubbed") and block 6 owns them.
 * But block 5 deletes `src/communication/*`, and it has to: a `SerialPort` can be
 * opened once, and two `Link`s over one transport would each have their own mutex,
 * so the legacy stack and the session cannot coexist on one port. The app's Save
 * and Flash buttons therefore have nowhere else to call. What lands here is a
 * behaviour-preserving *move* of the code the app already ran; what block 6 still
 * owns is read-back verification, `applyDefaults`, and reviewing the page range.
 *
 * The flash failure case is audit item **G**'s other half. The app's `startFlash`
 * had no try/catch, so a rejection left `escStore.activeTarget > -1`, which drives
 * `:prevent-close` on the modal -- the flash dialog wedged open with no error
 * shown. The UI fix is a `finally`; what makes it possible is the contract
 * asserted here: a failed flash **rejects**, promptly, with the channel named, and
 * leaves the session usable.
 */

import { describe, expect, it } from 'vitest';
import type { VirtualClock } from 'am32-core/clock';
import { EEPROM_SIZE, EepromLayout } from 'am32-core/eeprom/layout';
import { Mcu } from 'am32-core/mcu';
import { Am32Session } from 'am32-core/session';
import { SimEsc } from '../esc';
import { createSimHarness, type SimHarness, type SimHarnessOptions } from '../harness';

/** Copied from `session.test.ts`: advance the clock until `work` settles. */
async function drive<T> (clock: VirtualClock, work: Promise<T>): Promise<T> {
    const status = { settled: false };
    const tracked = work.then(
        (value) => {
            status.settled = true;
            return value;
        },
        (error: unknown) => {
            status.settled = true;
            throw error;
        }
    );
    tracked.catch(() => {});

    while (!status.settled) {
        const progressed = await clock.advanceToNextTimer();
        if (status.settled) {
            break;
        }
        if (!progressed) {
            throw new Error('drive: the virtual clock ran dry before the promise settled');
        }
    }
    return tracked;
}

interface Rig extends SimHarness {
    session: Am32Session;
    logs: string[];
}

function rig (options: SimHarnessOptions = {}): Rig {
    const harness = createSimHarness({ profile: 'betaflight', escCount: 1, ...options });
    const session = new Am32Session({ transport: harness.transport, clock: harness.clock });
    const logs: string[] = [];
    session.on('log', event => logs.push(`${event.level}: ${event.message}`));
    return { ...harness, session, logs };
}

/** Connect and get into passthrough, which is where both write paths start. */
async function inPassthrough (options: SimHarnessOptions = {}): Promise<Rig> {
    const h = rig(options);
    h.fc.mavlinkIdleGate = 0;
    await drive(h.clock, h.session.connect());
    await drive(h.clock, h.session.enterPassthrough());
    return h;
}

// ---- Intel HEX generation ----------------------------------------------------

const FLASH_OFFSET = 0x08000000;

function hexRecord (type: number, address: number, data: number[]): string {
    const bytes = [data.length, (address >> 8) & 0xFF, address & 0xFF, type, ...data];
    const sum = bytes.reduce((acc, b) => (acc + b) & 0xFF, 0);
    const checksum = (~sum + 1) & 0xFF;
    const hex = (n: number) => n.toString(16).toUpperCase().padStart(2, '0');
    return `:${[...bytes, checksum].map(hex).join('')}`;
}

/**
 * Build a hex file out of `{ address, data }` blocks, flash-absolute.
 *
 * Deliberately produces the same shape a real AM32 build does -- one extended
 * linear address record for the 0x0800 high half-word, then 16-byte data records
 * in ascending order, then an end-of-file record -- because `parseHex` groups
 * records by contiguity and `fillImage` sizes the image from the last one.
 */
function intelHex (blocks: { address: number, data: number[] }[]): string {
    const lines = [hexRecord(0x04, 0, [(FLASH_OFFSET >> 24) & 0xFF, (FLASH_OFFSET >> 16) & 0xFF])];
    for (const block of blocks) {
        for (let at = 0; at < block.data.length; at += 16) {
            lines.push(hexRecord(
                0x00,
                (block.address - FLASH_OFFSET + at) & 0xFFFF,
                block.data.slice(at, at + 16)
            ));
        }
    }
    lines.push(hexRecord(0x01, 0, []));
    return lines.join('\n') + '\n';
}

/** The 32-byte firmware-name block the build puts just below the EEPROM page. */
function nameBlock (name: string): number[] {
    const bytes = new Array<number>(32).fill(0x00);
    for (let i = 0; i < name.length && i < 31; i += 1) {
        bytes[i] = name.charCodeAt(i) & 0xFF;
    }
    return bytes;
}

/**
 * A firmware image for the simulated F051: a recognisable body from the firmware
 * start, and the name block at `eepromOffset - 32`, which is where both the
 * bootloader and the hex put it.
 */
function firmwareHex (options: { name?: string, bodyBytes?: number } = {}): string {
    const mcu = new Mcu(0x1F06);
    const start = mcu.getFirmwareStart();
    const eeprom = mcu.getEepromOffset();
    const bodyBytes = options.bodyBytes ?? 512;
    const body = Array.from({ length: bodyBytes }, (_, i) => (i * 7) & 0xFE);
    return intelHex([
        { address: FLASH_OFFSET + start, data: body },
        { address: FLASH_OFFSET + eeprom - 32, data: nameBlock(options.name ?? 'ARK_4IN1_F051') }
    ]);
}

const firstEsc = (h: Rig): SimEsc => h.escs[0] as SimEsc;

// ---- writeSettings ----------------------------------------------------------

describe('Am32Session.writeSettings', () => {
    it('writes the edited field and leaves every byte it does not name alone', async () => {
        const h = await inPassthrough();
        const esc = firstEsc(h);
        const before = esc.eeprom;

        const [result] = [await drive(h.clock, h.session.writeSettings(0, { TIMING_ADVANCE: 16 }))];

        expect(result.changed).toBe(true);
        expect(result.settings.TIMING_ADVANCE).toBe(16);

        const after = esc.eeprom;
        expect(after[EepromLayout.TIMING_ADVANCE.offset]).toBe(16);
        // The two byte ranges audit A destroyed: the firmware's
        // `reserved_eeprom_3[4]` and the live CAN fields.
        expect(Array.from(after.slice(13, 17))).toEqual([0xDE, 0xAD, 0xBE, 0xEF]);
        expect(Array.from(after.slice(176, 184))).toEqual([32, 1, 1, 10, 1, 200, 0, 1]);
        expect(Array.from(esc.canBlock)).toEqual([32, 1, 1, 10, 1, 200, 0, 1]);

        // Nothing else moved at all, byte for byte.
        const expected = Uint8Array.from(before);
        expected[EepromLayout.TIMING_ADVANCE.offset] = 16;
        expect(Array.from(after)).toEqual(Array.from(expected));
    });

    it('preserves a CAN block the audit\'s own reproduction would have shifted', async () => {
        // `can_node = 0x20` is a space, which `.trim()` deleted, shifting the
        // whole block left one byte; `filter_hz = 0xC8` is invalid UTF-8, which
        // came back as 253. This is the fault knob `esc[n].canBlock`.
        const esc = new SimEsc();
        esc.canBlock = [0x20, 2, 1, 20, 1, 0xC8, 0, 1];
        const h = await inPassthrough({ escs: [esc] });

        await drive(h.clock, h.session.writeSettings(0, { MOTOR_KV: 40 }));

        expect(Array.from(esc.canBlock)).toEqual([0x20, 2, 1, 20, 1, 0xC8, 0, 1]);
        expect(esc.eeprom[EepromLayout.MOTOR_KV.offset]).toBe(40);
    });

    it('builds the outgoing image from a fresh read, not from what the caller believes', async () => {
        // The base has to be the ESC's own current image: another client (or a
        // firmware upgrade path) may have moved bytes the caller has never seen,
        // and a patch must not resurrect a stale copy of them.
        const h = await inPassthrough();
        const esc = firstEsc(h);
        esc.poke(esc.eepromOffset + EepromLayout.BEEP_VOLUME.offset, [7]);

        const result = await drive(h.clock, h.session.writeSettings(0, { MOTOR_POLES: 12 }));

        expect(result.settings.BEEP_VOLUME).toBe(7);
        expect(esc.eeprom[EepromLayout.BEEP_VOLUME.offset]).toBe(7);
        expect(esc.eeprom[EepromLayout.MOTOR_POLES.offset]).toBe(12);
    });

    it('writes nothing when the patch changes nothing', async () => {
        const h = await inPassthrough();
        const esc = firstEsc(h);
        const writesBefore = esc.counts.write;

        const result = await drive(h.clock, h.session.writeSettings(0, {
            TIMING_ADVANCE: esc.eeprom[EepromLayout.TIMING_ADVANCE.offset] as number
        }));

        expect(result.changed).toBe(false);
        expect(esc.counts.write).toBe(writesBefore);
        expect(h.logs.some(line => line.includes('no changed settings'))).toBe(true);
    });

    it('names the channel when the write fails', async () => {
        const h = await inPassthrough({ escCount: 2 });
        // Channel 1 stops answering between the enumerate and the save, which is
        // exactly what a pulled signal wire looks like.
        (h.escs[1] as SimEsc).unresponsive = true;

        await expect(drive(h.clock, h.session.writeSettings(1, { TIMING_ADVANCE: 16 })))
            .rejects.toMatchObject({ name: 'SessionError', target: 1 });

        // And the session is still usable afterwards -- one dead channel does not
        // end the passthrough session.
        expect(h.session.state).toBe('passthrough');
        const ok = await drive(h.clock, h.session.writeSettings(0, { TIMING_ADVANCE: 16 }));
        expect(ok.changed).toBe(true);
    });

    it('refuses to write outside passthrough rather than timing out on the wire', async () => {
        const h = rig();
        h.fc.mavlinkIdleGate = 0;
        await drive(h.clock, h.session.connect());

        await expect(drive(h.clock, h.session.writeSettings(0, { TIMING_ADVANCE: 16 })))
            .rejects.toMatchObject({ name: 'SessionError', reason: 'passthrough' });
    });
});

// ---- flash ------------------------------------------------------------------

describe('Am32Session.flash', () => {
    it('streams the firmware, brackets it with the boot byte, and re-reads the ESC', async () => {
        const h = await inPassthrough();
        const esc = firstEsc(h);
        const mcu = new Mcu(0x1F06);
        const hex = firmwareHex();

        const info = await drive(h.clock, h.session.flash(0, hex));

        // The firmware body is really in flash.
        const body = esc.peek(mcu.getFirmwareStart(), 512);
        expect(Array.from(body)).toEqual(Array.from({ length: 512 }, (_, i) => (i * 7) & 0xFE));

        // The boot byte ends up set, which is what tells the bootloader the
        // application is complete. `EscView` renders 0x00 as "Flash was
        // unsuccessful".
        expect(esc.eeprom[EepromLayout.BOOT_BYTE.offset]).toBe(0x01);
        // And the settings survived the two EEPROM-page writes around the flash.
        expect(Array.from(esc.canBlock)).toEqual([32, 1, 1, 10, 1, 200, 0, 1]);
        expect(esc.eeprom[EepromLayout.LAYOUT_REVISION.offset]).toBe(3);

        // The ESC was reset and re-read, so the caller gets fresh info rather
        // than the image it started from.
        expect(esc.counts.reset).toBe(1);
        expect(info.settingsBuffer).toHaveLength(EEPROM_SIZE);
        expect(info.settings.BOOT_BYTE).toBe(0x01);
        expect(info.meta.am32.fileName).toBe('ARK_4IN1_F051');
    });

    it('clears the boot byte before it writes a single firmware page', async () => {
        // The order is the whole point: if the flash dies half way, the ESC must
        // come up in its bootloader rather than run a half-written application.
        const h = await inPassthrough();
        const esc = firstEsc(h);
        const seen: number[] = [];
        const realProgram = esc.programFlash.bind(esc);
        (esc as unknown as { programFlash: () => unknown }).programFlash = () => {
            seen.push(esc.eeprom[EepromLayout.BOOT_BYTE.offset] as number);
            return realProgram();
        };

        await drive(h.clock, h.session.flash(0, firmwareHex()));

        // The first program is the boot-byte-down EEPROM write itself, so the
        // value it observes is still 1; every firmware page after it sees 0.
        expect(seen.length).toBeGreaterThan(3);
        expect(seen[1]).toBe(0x00);
        expect(seen[seen.length - 2]).toBe(0x00);
    });

    it('reports progress in bytes so a modal can show a real bar', async () => {
        const h = await inPassthrough();
        const ticks: { current: number, total: number }[] = [];
        h.session.on('progress', (event) => {
            if (event.phase === 'flash') {
                ticks.push({ current: event.current, total: event.total });
            }
        });

        await drive(h.clock, h.session.flash(0, firmwareHex()));

        expect(ticks.length).toBeGreaterThan(2);
        expect(ticks[0]?.current).toBe(0);
        expect(ticks[ticks.length - 1]?.current).toBe(ticks[0]?.total);
        // Monotonic, and never past the total -- a bar that goes backwards or
        // over 100% is the usual symptom of a miscounted page loop.
        for (let i = 1; i < ticks.length; i += 1) {
            expect(ticks[i]!.current).toBeGreaterThanOrEqual(ticks[i - 1]!.current);
            expect(ticks[i]!.current).toBeLessThanOrEqual(ticks[i]!.total);
        }
    });

    it('rejects a hex built for another layout, and flashes it when told to', async () => {
        const h = await inPassthrough();

        await expect(drive(h.clock, h.session.flash(0, firmwareHex({ name: 'AM32_OTHER_4IN1_F051' }))))
            .rejects.toMatchObject({ name: 'SessionError', reason: 'image', target: 0 });
        // Nothing was written: the check runs before the boot byte is touched.
        expect(firstEsc(h).eeprom[EepromLayout.BOOT_BYTE.offset]).toBe(0x01);
        expect(firstEsc(h).counts.write).toBe(0);

        await drive(h.clock, h.session.flash(0, firmwareHex({ name: 'AM32_OTHER_4IN1_F051' }), {
            allowMcuMismatch: true
        }));
        expect(firstEsc(h).eeprom[EepromLayout.BOOT_BYTE.offset]).toBe(0x01);
    });

    it('still flashes an ESC whose own name does not read back', async () => {
        // A fresh or half-flashed board has no name to compare against -- and it is
        // exactly the board that needs flashing, so the check has to step aside
        // rather than lock it out. The app did this by accident, via a truthiness
        // guard; here it is deliberate, and it says which channel it did it for.
        const h = await inPassthrough({ escs: [new SimEsc({ firmwareName: '' })] });

        const info = await drive(h.clock, h.session.flash(0, firmwareHex({ name: 'AM32_ANY_BOARD_F051' })));

        expect(info.settings.BOOT_BYTE).toBe(0x01);
        expect(h.logs.some(line =>
            line.startsWith('warn:') && line.includes('ESC #1') && line.includes('no firmware name')
        )).toBe(true);
    });

    it('rejects a hex for a different MCU family', async () => {
        const h = await inPassthrough();

        await expect(drive(h.clock, h.session.flash(0, firmwareHex({ name: 'ARK_4IN1_G071' }))))
            .rejects.toMatchObject({ name: 'SessionError', reason: 'image' });
    });

    it('checks the hex against the target ESC, not against channel 0', async () => {
        // The app compared every flash against `firstValidEscData` -- ESC #1's
        // firmware name -- so flashing channel 3 on a mixed board checked the
        // wrong ESC. The session reads the name off the channel it is about to
        // write.
        const h = await inPassthrough({
            escs: [new SimEsc(), new SimEsc({ firmwareName: 'ARK_OTHER_F051' })]
        });

        await expect(drive(h.clock, h.session.flash(1, firmwareHex({ name: 'ARK_4IN1_F051' }))))
            .rejects.toMatchObject({ name: 'SessionError', reason: 'image', target: 1 });
        await drive(h.clock, h.session.flash(1, firmwareHex({ name: 'ARK_OTHER_F051' })));
    });

    it('never addresses the EEPROM page, even when the hex reaches past it', async () => {
        // The app streamed pages 0x04..0x40 -- the end of *flash* -- bounded only
        // by the image length, so a hex with records above the application region
        // took the settings page with it. The application genuinely ends where the
        // EEPROM page begins (AM32 `STM32F051K6TX_FLASH.ld:43-46`), so that is the
        // ceiling.
        const mcu = new Mcu(0x1F06);
        const eeprom = mcu.getEepromOffset();
        const h = await inPassthrough();
        const esc = firstEsc(h);

        const addresses: number[] = [];
        const realSetAddress = esc.setAddress.bind(esc);
        (esc as unknown as { setAddress: (a: number) => unknown }).setAddress = (address: number) => {
            addresses.push(address);
            return realSetAddress(address);
        };

        const hex = intelHex([
            { address: FLASH_OFFSET + mcu.getFirmwareStart(), data: Array.from({ length: 256 }, () => 0x5A) },
            { address: FLASH_OFFSET + eeprom - 32, data: nameBlock('ARK_4IN1_F051') },
            // Records inside the settings page and beyond it. A real AM32 build
            // does not produce these; a hand-built or mis-linked one can.
            { address: FLASH_OFFSET + eeprom, data: Array.from({ length: 512 }, () => 0xA5) }
        ]);

        await drive(h.clock, h.session.flash(0, hex));

        // The two settings writes are *at* the EEPROM base; nothing goes above it.
        expect(addresses.filter(address => address > eeprom)).toEqual([]);
        expect(addresses.filter(address => address === eeprom).length).toBeGreaterThanOrEqual(2);
        expect(Array.from(esc.canBlock)).toEqual([32, 1, 1, 10, 1, 200, 0, 1]);
        // Nothing from the stray records reached flash.
        expect(Array.from(esc.peek(eeprom + EEPROM_SIZE, 16)).every(b => b === 0xFF)).toBe(true);
    });

    it('rejects a file that is not Intel HEX at all', async () => {
        const h = await inPassthrough();

        await expect(drive(h.clock, h.session.flash(0, 'this is not a hex file')))
            .rejects.toMatchObject({ name: 'SessionError', reason: 'image' });
    });
});

describe('audit G: a failed flash rejects so the modal can be released', () => {
    it('rejects with the channel named when the ESC stops answering mid-flash', async () => {
        const h = await inPassthrough({ escCount: 2 });
        const esc = firstEsc(h);
        // Die after a few pages, the way a brown-out or a pulled wire does.
        const realProgram = esc.programFlash.bind(esc);
        const state = { writes: 0 };
        (esc as unknown as { programFlash: () => unknown }).programFlash = () => {
            state.writes += 1;
            if (state.writes > 3) {
                esc.unresponsive = true;
            }
            return realProgram();
        };

        await expect(drive(h.clock, h.session.flash(0, firmwareHex())))
            .rejects.toMatchObject({ name: 'SessionError', target: 0 });

        // The state machine did not get stuck in `enumerating`/mid-flash: the
        // session is back in passthrough and another channel still works. That is
        // what lets the UI toast the failure and release the modal instead of
        // wedging it open.
        expect(h.session.state).toBe('passthrough');
        expect(h.session.inPassthrough).toBe(true);
        const results = await drive(h.clock, h.session.enumerate());
        expect(results[1]).toMatchObject({ target: 1, ok: true });
    });

    it('rejects rather than hanging when the channel never comes up', async () => {
        const h = await inPassthrough({ escCount: 2 });
        (h.escs[1] as SimEsc).unresponsive = true;

        await expect(drive(h.clock, h.session.flash(1, firmwareHex())))
            .rejects.toMatchObject({ name: 'SessionError', reason: 'esc-init', target: 1 });
    });
});

describe('fault knob: esc[n].slowBy(ms) -- a slow ESC must not fail a flash', () => {
    it('flashes an ESC that answers 300 ms late on every command', async () => {
        // The 600 ms case, which is block 6's done-when, is below -- with the
        // verify read in the path, which is what makes 600 the interesting number.
        // What this pins is that the page-write budget comes from the policy
        // rather than from the 200 ms literal audit item C described.
        const h = await inPassthrough();
        const esc = firstEsc(h);
        esc.slowBy(300);

        const info = await drive(h.clock, h.session.flash(0, firmwareHex({ bodyBytes: 256 })));

        expect(info.settings.BOOT_BYTE).toBe(0x01);
        expect(esc.eeprom[EepromLayout.BOOT_BYTE.offset]).toBe(0x01);
    });

    it('block 6 done-when: flashes an ESC that answers 600 ms late, verify included', async () => {
        // Block 6's second done-when: an ESC 600 ms late on *every* 4-way command,
        // with verification on, must still flash.
        //
        // Be precise about what this pins, because it is easy to overclaim. Every
        // exchange in the flash has to have room for 600 ms on top of the FC's own
        // budget, and the one that did not was the 32-byte firmware-name read, whose
        // derivation is ~300 ms -- so at `HOST_MARGIN_MS = 250` this fails in
        // `checkImageMatchesEsc`, before a single byte is written, with or without
        // verification. The verify reads are comfortable by comparison (a 256-byte
        // read is 1385 ms against ~765 ms of cost). What this test establishes is
        // that the *whole* path tolerates the plan's stated 600 ms with the read-backs
        // in it; `timeout-policy.test.ts > absorbs an ESC that answers every command
        // 600 ms late` is where each exchange type is checked individually.
        const h = await inPassthrough();
        const esc = firstEsc(h);
        esc.slowBy(600);

        const info = await drive(h.clock, h.session.flash(0, firmwareHex()));

        expect(info.settings.BOOT_BYTE).toBe(0x01);
        expect(esc.eeprom[EepromLayout.BOOT_BYTE.offset]).toBe(0x01);
        // The image really landed, so the verify pass really ran against it.
        expect(Array.from(esc.peek(new Mcu(0x1F06).getFirmwareStart(), 8)))
            .toEqual(Array.from({ length: 8 }, (_, i) => (i * 7) & 0xFE));
        expect(Array.from(esc.canBlock)).toEqual([32, 1, 1, 10, 1, 200, 0, 1]);
        // And it really was verifying: one read-back per chunk over the whole
        // application region, all of them inside the budget at 600 ms late.
        expect(esc.counts.read).toBeGreaterThan(100);
    });
});

// ---- block 6: read-back verification ----------------------------------------

/**
 * The write paths verify by reading back, and the exemption is exactly one byte.
 *
 * Why read-back verification is needed at all, given that the bootloader already
 * verifies its own writes with a `memcmp` and reports a mismatch as a bad ACK
 * (`Mcu/f051/Src/eeprom.c:61-62`, `bootloader/main.c:527-528`): the gap is not in
 * the ESC, it is in the **flight controller**. `BL_WriteA` leaks `ACK_OK` when its
 * final `BL_GetACK` times out (`AP_BLHeli.cpp:928-932`), so a write the ESC never
 * confirmed -- or never received -- reaches the host as a success. That is what
 * `esc[n].silentWriteFailure` reproduces, and it is the only shape of failure the
 * bootloader's own verify cannot report.
 *
 * The exemption is EEPROM byte 2 and nothing else. A write whose address is
 * *exactly* the EEPROM base and whose payload is longer than two bytes has byte 2
 * replaced with the bootloader's own version before it reaches flash
 * (`bootloader/main.c:517-525`, `BOOTLOADER_VERSION` = 18 at `Inc/version.h:5`).
 * Verified with a subagent for this block: that is the only substitution anywhere
 * on the write path, and the read path returns raw flash with no special case for
 * the EEPROM page, so bytes 0, 1 and 3..191 must match byte for byte.
 */
describe('Am32Session.writeSettings: read-back verification', () => {
    it('exempts EEPROM byte 2, which the bootloader stamps with its own version', async () => {
        // The one byte that cannot round-trip. The image says one thing, the
        // bootloader writes its own version over it, and a whole-image compare
        // therefore always fails here -- so a verification that did not know this
        // would make every save fail on hardware while passing against an ESC
        // whose stored byte happens to match its bootloader.
        const esc = new SimEsc({ bootloaderVersion: 18 });
        esc.poke(esc.eepromOffset + EepromLayout.BOOT_LOADER_REVISION.offset, [7]);
        const h = await inPassthrough({ escs: [esc] });

        const result = await drive(h.clock, h.session.writeSettings(0, { TIMING_ADVANCE: 16 }));

        expect(result.verified).toBe(true);
        expect(esc.eeprom[EepromLayout.TIMING_ADVANCE.offset]).toBe(16);
        // The result describes what the ESC actually holds, stamp included, rather
        // than what the host sent -- which is what makes it safe to mirror into a
        // client's `settingsBuffer` and start the next write from.
        expect(result.image[EepromLayout.BOOT_LOADER_REVISION.offset]).toBe(18);
        expect(result.settings.BOOT_LOADER_REVISION).toBe(18);
    });

    it('rejects a write the ESC accepted and did not keep', async () => {
        const h = await inPassthrough();
        const esc = firstEsc(h);
        esc.silentWriteFailure = true;

        await expect(drive(h.clock, h.session.writeSettings(0, { TIMING_ADVANCE: 16 })))
            .rejects.toMatchObject({ name: 'SessionError', reason: 'esc-verify', target: 0 });

        // And it says which byte, because a hardware checkpoint that only learns
        // "the write did not verify" has nothing to go on.
        expect(h.logs.some(line => line.includes('did not verify'))).toBe(true);
        expect(esc.eeprom[EepromLayout.TIMING_ADVANCE.offset]).toBe(8);
    });

    it('retries the write when the first attempt does not stick', async () => {
        const h = await inPassthrough();
        const esc = firstEsc(h);
        esc.silentWriteFailure = 1;

        const result = await drive(h.clock, h.session.writeSettings(0, { TIMING_ADVANCE: 16 }));

        expect(result.verified).toBe(true);
        expect(esc.counts.write).toBe(2);
        expect(esc.eeprom[EepromLayout.TIMING_ADVANCE.offset]).toBe(16);
    });

    it('leaves the CAN block and the reserved bytes alone across a verified write', async () => {
        // Block 6's first done-when, restated with verification in the path: it is
        // the *verified* write that must be byte-preserving, not just the write.
        const h = await inPassthrough();
        const esc = firstEsc(h);
        const before = esc.eeprom;
        const readsBefore = esc.counts.read;

        const result = await drive(h.clock, h.session.writeSettings(0, { MOTOR_KV: 40 }));

        expect(result.verified).toBe(true);
        // Two reads: the base image the patch is encoded onto, and the read-back.
        expect(esc.counts.read - readsBefore).toBe(2);
        expect(Array.from(esc.eeprom.slice(13, 17))).toEqual([0xDE, 0xAD, 0xBE, 0xEF]);
        expect(Array.from(esc.eeprom.slice(176, 184))).toEqual([32, 1, 1, 10, 1, 200, 0, 1]);
        const expected = Uint8Array.from(before);
        expected[EepromLayout.MOTOR_KV.offset] = 40;
        expect(Array.from(esc.eeprom)).toEqual(Array.from(expected));
    });

    it('answers a failed verify read by re-initialising the channel, bounded by the page attempts', async () => {
        // A verify read that fails as an exchange used to be fatal on the spot:
        // "a channel that has stopped answering". Issue #10 found that channel on
        // hardware -- an ESC that dropped out of its bootloader mid-write and
        // came back one deaf cycle later -- so the failure is now the
        // channel-lost flavour of RetryablePageFailure: re-init, rewrite, and
        // only after the page attempts run out does the read's own reason
        // surface. Here the reads never recover, so all four attempts burn and
        // the original failure survives unchanged.
        const h = await inPassthrough();
        const esc = firstEsc(h);

        // Break reads only after the base image has been read, so the failure lands
        // on the verify rather than before the write.
        const realRead = esc.read.bind(esc);
        (esc as unknown as { read: (n: number) => unknown }).read = (length: number) => {
            const result = realRead(length);
            esc.shortRead = true;
            return result;
        };

        const failure = await drive(h.clock, h.session.writeSettings(0, { TIMING_ADVANCE: 16 }))
            .then(() => null, (error: unknown) => error as { reason?: string, target?: number });

        // `esc-command` rather than `esc-read`: the FC's own read budget expires
        // first, so it answers a non-OK ACK, which the ACK check catches before the
        // short-reply check. `esc-read` is the ArduPilot `ACK_OK`-with-one-byte case
        // (block 4's design decision 3). What matters here is that it is not
        // `esc-verify`, and that the retries were page-bounded: four writes
        // (PAGE_WRITE_ATTEMPTS) with a re-init before each rewrite.
        expect(failure?.reason).toBe('esc-command');
        expect(failure?.target).toBe(0);
        expect(esc.counts.write).toBe(4);
        expect(esc.counts.connect).toBe(4);
        expect(h.logs.some(line => line.includes('re-initialising the channel'))).toBe(true);
    });

    it('skips the read-back when the caller asks it to', async () => {
        // Block 7's `--no-verify`. The write still happens; what goes away is the
        // exchange that proves it, so the result says `verified: false` rather than
        // claiming something it did not check.
        const h = await inPassthrough();
        const esc = firstEsc(h);
        esc.silentWriteFailure = true;
        const readsBefore = esc.counts.read;

        const result = await drive(h.clock, h.session.writeSettings(0, { TIMING_ADVANCE: 16 }, {
            verify: false
        }));

        expect(result.verified).toBe(false);
        expect(result.changed).toBe(true);
        expect(esc.counts.read - readsBefore).toBe(1);
    });
});

describe('Am32Session.flash: per-chunk verification', () => {
    it('re-writes the whole page from its base when a chunk does not verify', async () => {
        // The retry granularity is the *page*, not the chunk, and this is the test
        // that pins it. Flash can only clear bits, so re-sending one 256-byte chunk
        // into a page that was already programmed cannot repair it -- only the
        // page-aligned write that erases the page first can. AM32's own bootloader
        // updater does exactly this: `off = page_base; continue;`
        // (`AM32/Src/bootloader_update.c:99-113`).
        const h = await inPassthrough();
        const esc = firstEsc(h);
        const mcu = new Mcu(0x1F06);
        const pageBase = mcu.getFirmwareStart();

        const addresses: number[] = [];
        const realSetAddress = esc.setAddress.bind(esc);
        (esc as unknown as { setAddress: (a: number) => unknown }).setAddress = (address: number) => {
            addresses.push(address);
            return realSetAddress(address);
        };

        // Swallow the second firmware chunk (the first write of all is the
        // boot-byte-down EEPROM write), which lands mid-page at pageBase + 0x100.
        let writes = 0;
        const realProgram = esc.programFlash.bind(esc);
        (esc as unknown as { programFlash: () => unknown }).programFlash = () => {
            writes += 1;
            if (writes === 3) {
                esc.silentWriteFailure = 1;
            }
            return realProgram();
        };

        const progress: number[] = [];
        h.session.on('progress', (event) => {
            if (event.phase === 'flash') {
                progress.push(event.current);
            }
        });

        await drive(h.clock, h.session.flash(0, firmwareHex()));

        // The page was streamed twice from its base, and the image is intact.
        //
        // Three, not two: one clean pass over a page already addresses its base twice
        // -- once for the chunk write and once for the read-back that verifies it --
        // so `>= 2` is satisfied by a retry that resumes at the failed chunk and
        // proves nothing. Two passes give four.
        expect(addresses.filter(address => address === pageBase).length).toBeGreaterThanOrEqual(3);
        // Re-writing a page pauses the bar rather than rewinding it. A bar that goes
        // backwards is the usual symptom of a miscounted page loop, and this is the
        // only case that can produce one.
        for (let i = 1; i < progress.length; i += 1) {
            expect(progress[i]!).toBeGreaterThanOrEqual(progress[i - 1]!);
        }
        expect(Array.from(esc.peek(pageBase, 512)))
            .toEqual(Array.from({ length: 512 }, (_, i) => (i * 7) & 0xFE));
        expect(esc.eeprom[EepromLayout.BOOT_BYTE.offset]).toBe(0x01);
    });

    it('gives up after a bounded number of page attempts, leaving the ESC in its bootloader', async () => {
        const h = await inPassthrough();
        const esc = firstEsc(h);

        let writes = 0;
        const realProgram = esc.programFlash.bind(esc);
        (esc as unknown as { programFlash: () => unknown }).programFlash = () => {
            writes += 1;
            if (writes === 2) {
                esc.silentWriteFailure = true;
            }
            return realProgram();
        };

        await expect(drive(h.clock, h.session.flash(0, firmwareHex())))
            .rejects.toMatchObject({ name: 'SessionError', reason: 'esc-verify', target: 0 });

        // The boot byte was cleared before the stream began and never set back, so
        // the ESC comes up in its bootloader rather than running half an image.
        // `EscView` renders this as "Flash was unsuccessful".
        expect(esc.eeprom[EepromLayout.BOOT_BYTE.offset]).toBe(0x00);
    });

    it('verifies the boot-byte write before it streams a single firmware page', async () => {
        // If the EEPROM write that clears byte 0 silently does nothing, the whole
        // safety property of the bracket is gone: the flash would proceed over a
        // board that still claims to hold a complete application. So that write is
        // verified too, and its failure stops the flash before anything is streamed.
        const h = await inPassthrough();
        const esc = firstEsc(h);
        esc.silentWriteFailure = true;

        const failure = await drive(h.clock, h.session.flash(0, firmwareHex()))
            .then(() => null, (error: unknown) => error as { reason?: string, message?: string });

        expect(failure?.reason).toBe('esc-verify');
        // It failed *on the boot byte*, not on the first firmware page. Asserting the
        // reason alone is not enough: with the boot-byte write unverified the flash
        // still fails, one page later, with the same reason and the same end state.
        expect(failure?.message).toContain('boot byte');
        // And the attempt bound held: four write-and-verify attempts at the page,
        // then it gives up rather than sitting there.
        expect(esc.counts.write).toBe(4);

        expect(esc.eeprom[EepromLayout.BOOT_BYTE.offset]).toBe(0x01);
        // Nothing above the firmware start was touched.
        const body = esc.peek(new Mcu(0x1F06).getFirmwareStart(), 16);
        expect(Array.from(body).every(byte => byte === 0xFF)).toBe(true);
    });

    it('skips the read-backs when the caller asks it to', async () => {
        const h = await inPassthrough();
        const esc = firstEsc(h);

        const verified = await drive(h.clock, h.session.flash(0, firmwareHex()));
        const withVerify = esc.counts.read;

        const h2 = await inPassthrough();
        const esc2 = firstEsc(h2);
        await drive(h2.clock, h2.session.flash(0, firmwareHex(), { verify: false }));

        expect(verified.settings.BOOT_BYTE).toBe(0x01);
        expect(esc2.eeprom[EepromLayout.BOOT_BYTE.offset]).toBe(0x01);
        // One read per chunk is what verification costs, and it is a lot of reads:
        // the whole application region, 108 chunks of it.
        expect(esc2.counts.read).toBeLessThan(withVerify - 100);
    });

    it('pads an odd-length tail so the bootloader will accept it', async () => {
        // `save_flash_nolib` refuses an odd length outright (`eeprom.c:20-22`,
        // halfword programming), and it refuses it *after* the page has been
        // erased on an aligned write. A real AM32 build ends on the 32-byte name
        // block so this never comes up; a hand-built or mis-linked hex can produce
        // it, and the failure mode is an ESC with an erased last page.
        const mcu = new Mcu(0x1F06);
        const h = await inPassthrough();
        const esc = firstEsc(h);

        const hex = intelHex([
            { address: FLASH_OFFSET + mcu.getFirmwareStart(), data: [1, 2, 3, 4, 5] },
            { address: FLASH_OFFSET + mcu.getEepromOffset() - 32, data: nameBlock('ARK_4IN1_F051') }
        ]);
        await drive(h.clock, h.session.flash(0, hex));

        expect(Array.from(esc.peek(mcu.getFirmwareStart(), 6))).toEqual([1, 2, 3, 4, 5, 0xFF]);
        expect(esc.eeprom[EepromLayout.BOOT_BYTE.offset]).toBe(0x01);
    });
});

// ---- block 6: applyDefaults --------------------------------------------------

describe('Am32Session.applyDefaults', () => {
    it('resets the tunables and leaves the ESC its identity', async () => {
        const h = await inPassthrough();
        const esc = firstEsc(h);
        // A board someone has been editing, plus the two bytes that say which ESC
        // it is and what firmware it runs.
        esc.poke(esc.eepromOffset + EepromLayout.TIMING_ADVANCE.offset, [30]);
        esc.canBlock = [7, 3, 1, 20, 1, 0xC8, 0, 1];
        const before = esc.eeprom;

        const result = await drive(h.clock, h.session.applyDefaults(0));

        expect(result.changed).toBe(true);
        expect(result.verified).toBe(true);

        const after = esc.eeprom;
        // AM32's own default_settings[]: advance_level 0x1A, pwm 0x18, poles 0x0E.
        expect(after[EepromLayout.TIMING_ADVANCE.offset]).toBe(0x1A);
        expect(after[EepromLayout.PWM_FREQUENCY.offset]).toBe(0x18);
        expect(after[EepromLayout.MOTOR_POLES.offset]).toBe(0x0E);

        // Identity, all six fields of it. The default image contains a value for
        // every one of these and writing any of them is a bug:
        //   - boot byte 0x01 would claim a complete application on a half-flashed board
        //   - layout revision 3 would make an older ESC's firmware skip its own migration
        //   - firmware version 1.35 is the default file's, not this ESC's
        //   - the CAN block is per-ESC identity with no editor in the configurator
        expect(after[EepromLayout.BOOT_BYTE.offset]).toBe(before[EepromLayout.BOOT_BYTE.offset]);
        expect(after[EepromLayout.LAYOUT_REVISION.offset]).toBe(3);
        expect(after[EepromLayout.MAIN_REVISION.offset]).toBe(3);
        expect(after[EepromLayout.SUB_REVISION.offset]).toBe(0);
        expect(Array.from(esc.canBlock)).toEqual([7, 3, 1, 20, 1, 0xC8, 0, 1]);
        // And the firmware's own reserved_eeprom_3, which the default image has
        // ASCII "051 " in and the layout does not name at all.
        expect(Array.from(after.slice(13, 17))).toEqual([0xDE, 0xAD, 0xBE, 0xEF]);
    });

    it('does not set the boot byte on a board that has none', async () => {
        // The identity assertion in the test above is vacuous for this one byte,
        // because the simulated ESC and the default image both hold 0x01. This is
        // the case that matters: a half-flashed board, where the bootloader is
        // holding on precisely because byte 0 is 0x00. Writing the default image's
        // 0x01 would tell it a complete application is present and send it jumping
        // into one that is not there
        // (`AM32-bootloader/bootloader/main.c:306-319`).
        const h = await inPassthrough();
        const esc = firstEsc(h);
        esc.poke(esc.eepromOffset + EepromLayout.BOOT_BYTE.offset, [0x00]);

        await drive(h.clock, h.session.applyDefaults(0));

        expect(esc.eeprom[EepromLayout.BOOT_BYTE.offset]).toBe(0x00);
        // The tunables still landed, so this is not passing because nothing happened.
        expect(esc.eeprom[EepromLayout.TIMING_ADVANCE.offset]).toBe(0x1A);
    });

    it('does not copy a CAN block out of a full-length defaults image', async () => {
        // Also vacuous in the test above, for the opposite reason: a 48-byte image
        // has no CAN block for the patch to carry. `ApplyDefaultsOptions.image`
        // accepts a full 192 bytes, and then dropping CAN_SETTINGS is the only thing
        // standing between "apply defaults to all four" and four ESCs with the same
        // DroneCAN node ID.
        const h = await inPassthrough();
        const esc = firstEsc(h);
        const image = new Uint8Array(EEPROM_SIZE).fill(0x00);
        image[EepromLayout.LAYOUT_REVISION.offset] = 3;
        image[EepromLayout.TIMING_ADVANCE.offset] = 21;
        image.set([99, 98, 97, 96, 95, 94, 93, 92], EepromLayout.CAN_SETTINGS.offset);

        await drive(h.clock, h.session.applyDefaults(0, { image }));

        expect(Array.from(esc.canBlock)).toEqual([32, 1, 1, 10, 1, 200, 0, 1]);
        expect(esc.eeprom[EepromLayout.TIMING_ADVANCE.offset]).toBe(21);
    });

    it('clears the startup melody, because 0xFF is the no-melody marker', async () => {
        const h = await inPassthrough();
        const esc = firstEsc(h);
        esc.poke(esc.eepromOffset + EepromLayout.STARTUP_MELODY.offset, [1, 2, 3, 4]);

        await drive(h.clock, h.session.applyDefaults(0));

        const melody = esc.eeprom.slice(
            EepromLayout.STARTUP_MELODY.offset,
            EepromLayout.STARTUP_MELODY.offset + EepromLayout.STARTUP_MELODY.size
        );
        expect(Array.from(melody).every(byte => byte === 0xFF)).toBe(true);
    });

    it('takes a supplied image, which is what the web app serves', async () => {
        // The app fetches /api/eeprom/<board>?version=N, which is 48 bytes of the
        // same shape. A short image is not a special case: every field that does
        // not fit is simply not in the patch.
        const h = await inPassthrough();
        const esc = firstEsc(h);
        const image = new Uint8Array(48);
        image[EepromLayout.LAYOUT_REVISION.offset] = 3;
        image[EepromLayout.TIMING_ADVANCE.offset] = 22;
        image[EepromLayout.MOTOR_KV.offset] = 100;

        await drive(h.clock, h.session.applyDefaults(0, { image }));

        expect(esc.eeprom[EepromLayout.TIMING_ADVANCE.offset]).toBe(22);
        expect(esc.eeprom[EepromLayout.MOTOR_KV.offset]).toBe(100);
        expect(Array.from(esc.canBlock)).toEqual([32, 1, 1, 10, 1, 200, 0, 1]);
    });

    it('does not write the v3-only fields to a layout-revision-2 ESC', async () => {
        // Version gating, which only works because the revision comes from the
        // ESC's own image. The eight fields at 0x05..0x0C do not exist at revision
        // 2, and the firmware populates them itself when it migrates
        // (AM32/Src/settings.c:23-36).
        const esc = new SimEsc({ layoutRevision: 2 });
        esc.poke(esc.eepromOffset + 0x05, [0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88]);
        const h = await inPassthrough({ escs: [esc] });

        await drive(h.clock, h.session.applyDefaults(0));

        expect(Array.from(esc.eeprom.slice(0x05, 0x0D)))
            .toEqual([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88]);
        // The revision-independent fields did get the defaults.
        expect(esc.eeprom[EepromLayout.TIMING_ADVANCE.offset]).toBe(0x1A);
        expect(esc.eeprom[EepromLayout.LAYOUT_REVISION.offset]).toBe(2);
    });

    it('verifies like any other write, and says so when it fails', async () => {
        const h = await inPassthrough();
        firstEsc(h).silentWriteFailure = true;

        await expect(drive(h.clock, h.session.applyDefaults(0)))
            .rejects.toMatchObject({ name: 'SessionError', reason: 'esc-verify', target: 0 });
    });
});

describe('fault knob: esc[n].bootloaderDropout -- a channel lost mid-write is re-inited (issue #10)', () => {
    it('re-inits the channel and finishes the flash', async () => {
        // The hardware shape: mid-flash the ESC drops out of its bootloader, so
        // every remaining write and verify read fails as an exchange -- not a
        // mismatch. Before #10 that propagated as fatal ("a channel that has
        // stopped talking"); now the page loop re-runs cmd_DeviceInitFlash and
        // rewrites the failing page.
        const mcu = new Mcu(0x1F06);
        const h = await inPassthrough();
        const esc = firstEsc(h);

        const connectsBefore = esc.counts.connect;
        // Fires mid-image, inside a page: writes are 3 operations per chunk.
        esc.bootloaderDropout = 40;

        const info = await drive(h.clock, h.session.flash(0, firmwareHex()));

        // The recovery re-init, on top of the flash's own post-reset read-back.
        expect(esc.counts.connect).toBeGreaterThanOrEqual(connectsBefore + 2);
        expect(esc.bootloaderDropout).toBe(false);
        expect(Array.from(esc.peek(mcu.getFirmwareStart(), 512)))
            .toEqual(Array.from({ length: 512 }, (_, i) => (i * 7) & 0xFE));
        expect(esc.eeprom[EepromLayout.BOOT_BYTE.offset]).toBe(0x01);
        expect(info.settings.BOOT_BYTE).toBe(0x01);
        expect(h.logs.some(line => line.startsWith('warn:') && line.includes('re-initialising the channel')))
            .toBe(true);
    });

    it('recovers a settings write the same way', async () => {
        const h = await inPassthrough();
        const esc = firstEsc(h);

        // Dies on the settings page's verify read; the page write itself is
        // set-address + set-buffer + program.
        esc.bootloaderDropout = 4;

        const result = await drive(h.clock, h.session.writeSettings(0, { TIMING_ADVANCE: 16 }));

        expect(result.changed).toBe(true);
        expect(result.verified).toBe(true);
        expect(esc.eeprom[EepromLayout.TIMING_ADVANCE.offset]).toBe(16);
        expect(h.logs.some(line => line.includes('re-initialising the channel'))).toBe(true);
    });

    it('gives up with the write\'s own failure when the channel never comes back', async () => {
        // The recovery is bounded: one init walk (CHANNEL_RECOVERY_INIT_RETRIES),
        // then the original failure propagates. A channel that dies mid-write
        // and stays dead must not burn all four page attempts against a
        // bootloader that is not there.
        const h = await inPassthrough();
        const esc = firstEsc(h);

        let writes = 0;
        const realProgram = esc.programFlash.bind(esc);
        (esc as unknown as { programFlash: () => unknown }).programFlash = () => {
            writes += 1;
            if (writes === 8) {
                esc.unresponsive = true;
            }
            return realProgram();
        };

        await expect(drive(h.clock, h.session.flash(0, firmwareHex())))
            .rejects.toMatchObject({ name: 'SessionError', target: 0 });

        // It tried the re-init road once and took the exit, not the rewrite one.
        expect(h.logs.some(line => line.includes('re-initialising the channel'))).toBe(true);
        expect(h.logs.some(line => line.includes('re-writing it from its base'))).toBe(false);
    });
});

describe('fault knob: esc[n].failingFlashCell -- a page only a re-erase can repair', () => {
    it('recovers a chunk the bootloader itself rejected, by re-writing its page', async () => {
        // The case the page-base retry exists for, and the one that is easy to leave
        // out. A cell that will not hold its charge makes the bootloader's own memcmp
        // fail (`Mcu/f051/Src/eeprom.c:56-62`), so the ESC answers a bad ACK -- which
        // arrives as `esc-command`, not `esc-verify`. The page is now partially
        // programmed with bits that cannot be set back, so the link re-sending the
        // same chunk fails for as long as it tries. Only the page-base write, which
        // erases first, recovers.
        const mcu = new Mcu(0x1F06);
        const pageBase = mcu.getFirmwareStart();
        const h = await inPassthrough();
        const esc = firstEsc(h);

        const addresses: number[] = [];
        const realSetAddress = esc.setAddress.bind(esc);
        (esc as unknown as { setAddress: (a: number) => unknown }).setAddress = (address: number) => {
            addresses.push(address);
            return realSetAddress(address);
        };

        // Sabotage the second firmware chunk, mid-page.
        let writes = 0;
        const realProgram = esc.programFlash.bind(esc);
        (esc as unknown as { programFlash: () => unknown }).programFlash = () => {
            writes += 1;
            if (writes === 3) {
                esc.failingFlashCell = 1;
            }
            return realProgram();
        };

        await drive(h.clock, h.session.flash(0, firmwareHex()));

        // See the note on the same assertion above for why this is 3 and not 2.
        expect(addresses.filter(address => address === pageBase).length).toBeGreaterThanOrEqual(3);
        expect(Array.from(esc.peek(pageBase, 512)))
            .toEqual(Array.from({ length: 512 }, (_, i) => (i * 7) & 0xFE));
        expect(esc.eeprom[EepromLayout.BOOT_BYTE.offset]).toBe(0x01);
        expect(h.logs.some(line => line.startsWith('warn:') && line.includes('re-writing it from its base')))
            .toBe(true);
    });

    it('does not re-write a page when the ESC has simply stopped answering', async () => {
        // The other side of the same predicate. A timeout means the channel is gone,
        // and four page attempts on top of the link's ten would turn a prompt failure
        // into a minute of silence for no possible gain.
        const h = await inPassthrough();
        const esc = firstEsc(h);

        let writes = 0;
        const realProgram = esc.programFlash.bind(esc);
        (esc as unknown as { programFlash: () => unknown }).programFlash = () => {
            writes += 1;
            if (writes === 2) {
                esc.unresponsive = true;
            }
            return realProgram();
        };

        await expect(drive(h.clock, h.session.flash(0, firmwareHex())))
            .rejects.toMatchObject({ name: 'SessionError', target: 0 });

        // One page's worth of link attempts, not four pages' worth.
        expect(h.logs.some(line => line.includes('re-writing it from its base'))).toBe(false);
    });
});

describe('fault knob: esc[n].silentWriteFailure -- an accepted write that did not stick', () => {
    it('is invisible without a read-back, and fatal with one', async () => {
        // The knob's own test, and the reason verification is not ceremony: with
        // `verify: false` the session reports a successful save of bytes that never
        // reached the ESC. That is precisely what ArduPilot's leaked `ACK_OK`
        // (`AP_BLHeli.cpp:928-932`) does on real hardware.
        const h = await inPassthrough();
        const esc = firstEsc(h);
        esc.silentWriteFailure = true;

        const unchecked = await drive(h.clock, h.session.writeSettings(0, { MOTOR_POLES: 12 }, {
            verify: false
        }));
        expect(unchecked.changed).toBe(true);
        expect(unchecked.verified).toBe(false);
        expect(esc.eeprom[EepromLayout.MOTOR_POLES.offset]).toBe(14);

        await expect(drive(h.clock, h.session.writeSettings(0, { MOTOR_POLES: 12 })))
            .rejects.toMatchObject({ name: 'SessionError', reason: 'esc-verify' });
    });
});

describe('Am32Session.applyDefaults: an ARK board resets to its factory values', () => {
    it('writes the 4IN1\'s shipped ramp and inputs on layout 4, not AM32\'s', async () => {
        const h = await inPassthrough({ esc: { layoutRevision: 4, firmwareVersion: [32, 3] } });
        const esc = firstEsc(h);
        esc.poke(esc.eepromOffset + EepromLayout.MAX_RAMP.offset, [80]);

        await drive(h.clock, h.session.applyDefaults(0));

        const after = esc.eeprom;
        expect(after[EepromLayout.MAX_RAMP.offset]).toBe(10);
        expect(after[EepromLayout.MOTOR_KV.offset]).toBe(25);
        expect(after[EepromLayout.SERVO_LOW_THRESHOLD.offset]).toBe(135);
        expect(after[EepromLayout.LAYOUT_REVISION.offset]).toBe(4);
        expect(h.logs.some(line => line.includes('ARK_4IN1_F051 factory defaults'))).toBe(true);
    });

    it('arms the 12S CAN board\'s limits', async () => {
        const h = await inPassthrough({ esc: { firmwareName: 'ARK_G431_CAN', layoutRevision: 4, firmwareVersion: [32, 3] } });
        const esc = firstEsc(h);

        await drive(h.clock, h.session.applyDefaults(0));

        expect(esc.eeprom[EepromLayout.MAX_RAMP.offset]).toBe(5);
        expect(esc.eeprom[EepromLayout.TEMPERATURE_LIMIT.offset]).toBe(105);
        expect(esc.eeprom[EepromLayout.CURRENT_LIMIT.offset]).toBe(100);
    });

    it('leaves an upstream board on AM32\'s defaults', async () => {
        const h = await inPassthrough({ esc: { firmwareName: 'GENERIC_F051', layoutRevision: 4, firmwareVersion: [2, 20] } });
        const esc = firstEsc(h);

        await drive(h.clock, h.session.applyDefaults(0));

        expect(esc.eeprom[EepromLayout.MAX_RAMP.offset]).toBe(160);
    });
});

// ---- ARK32 layout 3 -> 4 ramp migration ---------------------------------------

describe('Am32Session.flash: ramp migration for layout-4 firmware', () => {
    /** The name block an ARK32 build from PR #134 on writes: name, version, layout. */
    const LAYOUT4 = 'ARK_4IN1_F051\u000032.0\u0000e4';

    const setRamp = (esc: SimEsc, raw: number) => {
        esc.poke(esc.eepromOffset + EepromLayout.MAX_RAMP.offset, [raw]);
    };

    it('converts an ARK layout-3 ramp to what it flew, and marks the page layout 4', async () => {
        const h = await inPassthrough();
        const esc = firstEsc(h);
        setRamp(esc, 20);
        const before = esc.eeprom;

        const info = await drive(h.clock, h.session.flash(0, firmwareHex({ name: LAYOUT4 }), { packCells: 6 }));

        const after = esc.eeprom;
        expect(after[EepromLayout.MAX_RAMP.offset]).toBe(10);
        expect(after[EepromLayout.LAYOUT_REVISION.offset]).toBe(4);
        expect(after[EepromLayout.BOOT_BYTE.offset]).toBe(0x01);
        // Only the ramp and the layout byte moved; the CAN block and every other
        // setting came through the bracket untouched.
        const changed = Array.from(after.keys()).filter(i => after[i] !== before[i]);
        expect(changed).toEqual([EepromLayout.LAYOUT_REVISION.offset, EepromLayout.MAX_RAMP.offset]);

        expect(info.rampMigration).toMatchObject({ from: 20, to: 10, cells: 6 });
        expect(info.settings.MAX_RAMP).toBe(10);
        expect(h.logs.some(line => line.includes('ESC #1: ramp 2.0 -> 1.0 %/ms'))).toBe(true);
    });

    it('refuses before writing anything when it has no cell count', async () => {
        const h = await inPassthrough();
        const esc = firstEsc(h);
        setRamp(esc, 20);
        const writesBefore = esc.counts.write;
        const before = esc.eeprom;

        await expect(drive(h.clock, h.session.flash(0, firmwareHex({ name: LAYOUT4 }))))
            .rejects.toMatchObject({ name: 'SessionError', reason: 'migration', target: 0 });

        expect(esc.counts.write).toBe(writesBefore);
        expect(Array.from(esc.eeprom)).toEqual(Array.from(before));
    });

    it('rejects a cell count that is not a pack', async () => {
        const h = await inPassthrough();
        await expect(drive(h.clock, h.session.flash(0, firmwareHex({ name: LAYOUT4 }), { packCells: 0 })))
            .rejects.toMatchObject({ name: 'SessionError', reason: 'migration' });
    });

    it('migrates once: a second flash before the ESC boots leaves the converted value', async () => {
        const h = await inPassthrough();
        const esc = firstEsc(h);
        // 0.5 %/ms on 6S flew 0.2; converting 0.2 again would give 0.1.
        setRamp(esc, 5);

        await drive(h.clock, h.session.flash(0, firmwareHex({ name: LAYOUT4 }), { packCells: 6 }));
        expect(esc.eeprom[EepromLayout.MAX_RAMP.offset]).toBe(2);

        const again = await drive(h.clock, h.session.flash(0, firmwareHex({ name: LAYOUT4 })));
        expect(esc.eeprom[EepromLayout.MAX_RAMP.offset]).toBe(2);
        expect(again.rampMigration).toBeUndefined();
    });

    it('leaves the ramp alone for firmware that does not declare layout 4', async () => {
        const h = await inPassthrough();
        const esc = firstEsc(h);
        setRamp(esc, 20);

        const info = await drive(h.clock, h.session.flash(0, firmwareHex({ name: 'ARK_4IN1_F051\u000032.0' }), { packCells: 6 }));

        expect(esc.eeprom[EepromLayout.MAX_RAMP.offset]).toBe(20);
        expect(esc.eeprom[EepromLayout.LAYOUT_REVISION.offset]).toBe(3);
        expect(info.rampMigration).toBeUndefined();
    });

    it('takes an ESC on upstream\'s RAMP build to ARK32 and converts its ramp', async () => {
        const h = await inPassthrough({ esc: { firmwareName: 'ARK_4IN1_RAMP_F051', firmwareVersionLabel: '', layoutRevision: 4, firmwareVersion: [2, 22] } });
        const esc = firstEsc(h);
        setRamp(esc, 160);
        const before = esc.eeprom;

        const info = await drive(h.clock, h.session.flash(0, firmwareHex({ name: LAYOUT4 })));

        const after = esc.eeprom;
        expect(after[EepromLayout.MAX_RAMP.offset]).toBe(5);
        expect(Array.from(after.keys()).filter(i => after[i] !== before[i])).toEqual([EepromLayout.MAX_RAMP.offset]);
        expect(info.rampMigration).toMatchObject({ source: 'upstream-ramp-build', from: 160, to: 5 });
        expect(h.logs.some(line => line.includes('ESC #1: ramp 16.0 -> 0.5 %/ms (upstream\'s ARK_4IN1_RAMP build'))).toBe(true);

        // The flash replaced the firmware name, so a second flash leaves the converted value.
        const again = await drive(h.clock, h.session.flash(0, firmwareHex({ name: LAYOUT4 })));
        expect(esc.eeprom[EepromLayout.MAX_RAMP.offset]).toBe(5);
        expect(again.rampMigration).toBeUndefined();
    });

    it('converts a RAMP build\'s ramp under allowMcuMismatch too', async () => {
        const h = await inPassthrough({ esc: { firmwareName: 'ARK_4IN1_RAMP_F051', firmwareVersionLabel: '', layoutRevision: 4, firmwareVersion: [2, 22] } });
        const esc = firstEsc(h);
        setRamp(esc, 10);

        await drive(h.clock, h.session.flash(0, firmwareHex({ name: LAYOUT4 }), { allowMcuMismatch: true }));

        expect(esc.eeprom[EepromLayout.MAX_RAMP.offset]).toBe(5);
    });

    it('leaves a 2.18 RAMP page alone, whose ramp byte is a name character ARK32 resets', async () => {
        const h = await inPassthrough({ esc: { firmwareName: 'ARK_4IN1_RAMP_F051', firmwareVersionLabel: '', layoutRevision: 2, firmwareVersion: [2, 18] } });
        const esc = firstEsc(h);
        setRamp(esc, 0x41);

        const info = await drive(h.clock, h.session.flash(0, firmwareHex({ name: LAYOUT4 })));

        expect(esc.eeprom[EepromLayout.MAX_RAMP.offset]).toBe(0x41);
        expect(info.rampMigration).toBeUndefined();
    });

    it('still refuses upstream\'s own ARK_4IN1 build on a RAMP-build ESC', async () => {
        const h = await inPassthrough({ esc: { firmwareName: 'ARK_4IN1_RAMP_F051', firmwareVersionLabel: '', layoutRevision: 4, firmwareVersion: [2, 22] } });
        const esc = firstEsc(h);
        const before = esc.eeprom;

        await expect(drive(h.clock, h.session.flash(0, firmwareHex({ name: 'ARK_4IN1_F051' }))))
            .rejects.toMatchObject({ name: 'SessionError', reason: 'image' });
        expect(Array.from(esc.eeprom)).toEqual(Array.from(before));
    });

    it('leaves an upstream AM32 page alone: upstream never scaled its ramp', async () => {
        const h = await inPassthrough({ esc: { firmwareVersion: [2, 20] } });
        const esc = firstEsc(h);
        setRamp(esc, 20);

        const info = await drive(h.clock, h.session.flash(0, firmwareHex({ name: LAYOUT4 })));

        expect(esc.eeprom[EepromLayout.MAX_RAMP.offset]).toBe(20);
        expect(esc.eeprom[EepromLayout.LAYOUT_REVISION.offset]).toBe(3);
        expect(info.rampMigration).toBeUndefined();
    });
});
