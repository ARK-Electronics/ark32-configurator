/**
 * What an ESC's boot byte (settings page byte 0) says about it.
 *
 * Every factory image and every configurator write leaves it at 1. A
 * configurator flash writes 0 before streaming the image and 1 after it, and
 * the bootloader starts the app only on 1 or 0xFF (`AM32-bootloader`
 * `main.c` `jump()`), so any other value is a flash that never finished and an
 * ESC that stays in its bootloader. 0xFF is a page nothing has configured
 * since it was erased, as a power cut between the bootloader's page erase and
 * program leaves it: the app still starts, and runs on whatever the page
 * holds, which is mostly 0xFF once its first boot has stamped the version.
 */

import { EepromLayout } from './layout';

export type PageState = 'ok' | 'unfinished-flash' | 'unconfigured';

export const BOOT_BYTE_CONFIGURED = 0x01;
export const BOOT_BYTE_ERASED = 0xFF;

export function pageState (page: Uint8Array): PageState {
    const bootByte = page[EepromLayout.BOOT_BYTE.offset];
    if (bootByte === BOOT_BYTE_CONFIGURED) {
        return 'ok';
    }
    return bootByte === BOOT_BYTE_ERASED ? 'unconfigured' : 'unfinished-flash';
}

/** What to tell the user, or null when there is nothing to say. */
export function describePageState (state: PageState): string | null {
    switch (state) {
    case 'unfinished-flash':
        return 'firmware incomplete: an earlier flash did not finish, so the bootloader will not start it. Flash it again';
    case 'unconfigured':
        return 'settings blank: the page was erased and never configured, so the firmware runs on leftover values. Reset it to defaults';
    default:
        return null;
    }
}
