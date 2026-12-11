import { describe, expect, it } from 'vitest';
import { describePageState, pageState } from './page-state';

const pageWithBootByte = (value: number) => {
    const page = new Uint8Array(192).fill(0x10);
    page[0] = value;
    return page;
};

describe('pageState', () => {
    it('reads a configured page as ok', () => {
        expect(pageState(pageWithBootByte(0x01))).toBe('ok');
        expect(describePageState('ok')).toBeNull();
    });

    it('reads boot byte 0 as a flash that never finished', () => {
        expect(pageState(pageWithBootByte(0x00))).toBe('unfinished-flash');
    });

    it('reads any value the bootloader will not start as unfinished', () => {
        expect(pageState(pageWithBootByte(0x02))).toBe('unfinished-flash');
    });

    it('reads an erased boot byte as unconfigured, whatever the rest holds', () => {
        expect(pageState(pageWithBootByte(0xFF))).toBe('unconfigured');
        expect(describePageState('unconfigured')).toMatch(/defaults/);
    });
});
