import { describe, expect, it } from 'vitest';
import { defaultSettings } from './defaults';
import { ARK_FACTORY_DEFAULTS } from './factory-defaults.generated';
import { boardDefaultSettings, encodeFactoryValue, factoryDefaultsFor } from './factory-defaults';
import { BUNDLED_SCHEMA, resolveSchema, type SchemaContext } from './schema';

const LAYOUT3: SchemaContext = { layout: 3, firmware: '32.0' };
const LAYOUT4: SchemaContext = { layout: 4, firmware: '32.3' };

describe('ARK factory defaults files', () => {
    it('cover every factory field the schema has at their layout, and every value encodes', () => {
        // A schema sync or an ARK32 file change that drifts the two apart fails
        // here instead of resetting a board with a field silently missing.
        expect(ARK_FACTORY_DEFAULTS.length).toBeGreaterThan(0);
        for (const file of ARK_FACTORY_DEFAULTS) {
            const context = { layout: file.eepromVersion, firmware: file.eepromVersion === 3 ? '32.0' : '32.3' };
            for (const field of Object.values(resolveSchema(BUNDLED_SCHEMA, context).fields)) {
                if (!field.factory || field.factory.optional) { continue; }
                const value = (file.settings as Record<string, number>)[field.factory.key];
                expect(value, `${file.product} e${file.eepromVersion} ${field.factory.key}`).toBeTypeOf('number');
                expect(() => encodeFactoryValue(field, value!)).not.toThrow();
            }
        }
    });
});

describe('boardDefaultSettings', () => {
    it('resets an ARK 4IN1 on layout 4 to what it ships with', () => {
        const patch = boardDefaultSettings(BUNDLED_SCHEMA, LAYOUT4, 'ARK_4IN1_F051');
        expect(patch).toMatchObject({
            MAX_RAMP: 10,
            MOTOR_KV: 25,
            SERVO_LOW_THRESHOLD: 135,
            SERVO_HIGH_THRESHOLD: 115,
            SERVO_NEUTRAL: 126,
            TEMPERATURE_LIMIT: 141,
            CURRENT_LIMIT: 102,
            ESC_PROTOCOL: 0
        });
    });

    it('gives a layout-3 4IN1 the 32.0 ramp, which that firmware scales to what 32.1+ runs', () => {
        expect(boardDefaultSettings(BUNDLED_SCHEMA, LAYOUT3, 'ARK_4IN1_F051').MAX_RAMP).toBe(20);
    });

    it('arms the 12S CAN board\'s thermal and current limits and its slower ramp', () => {
        expect(boardDefaultSettings(BUNDLED_SCHEMA, LAYOUT4, 'ARK_G431_CAN')).toMatchObject({
            MAX_RAMP: 5,
            TEMPERATURE_LIMIT: 105,
            CURRENT_LIMIT: 100
        });
    });

    it('leaves any other board, and a layout ARK has no file for, on the schema defaults', () => {
        expect(boardDefaultSettings(BUNDLED_SCHEMA, LAYOUT4, 'GENERIC_F051')).toEqual(defaultSettings(BUNDLED_SCHEMA, LAYOUT4));
        expect(boardDefaultSettings(BUNDLED_SCHEMA, LAYOUT4, null)).toEqual(defaultSettings(BUNDLED_SCHEMA, LAYOUT4));
        expect(factoryDefaultsFor('ARK_G431_CAN', 3)).toBeNull();
        expect(factoryDefaultsFor('ARK_4IN1_F051', 255)).toBeNull();
    });

    it('never writes identity, firmware bookkeeping or the CAN block', () => {
        const patch = boardDefaultSettings(BUNDLED_SCHEMA, LAYOUT4, 'ARK_G431_CAN');
        for (const alias of ['BOOT_BYTE', 'LAYOUT_REVISION', 'BOOT_LOADER_REVISION', 'MAIN_REVISION', 'SUB_REVISION', 'CAN_SETTINGS']) {
            expect(patch).not.toHaveProperty(alias);
        }
    });
});

describe('encodeFactoryValue', () => {
    const fields = resolveSchema(BUNDLED_SCHEMA, LAYOUT4).fields;

    it('passes the historical off sentinels through', () => {
        expect(encodeFactoryValue(fields.temperatureLimit!, 141)).toBe(141);
        expect(encodeFactoryValue(fields.currentLimit!, 102)).toBe(102);
    });

    it('refuses a value the field cannot hold exactly, as ARK32\'s encoder does', () => {
        expect(() => encodeFactoryValue(fields.maxRampSpeed!, 1.05)).toThrow(/exactly/);
        expect(() => encodeFactoryValue(fields.maxRampSpeed!, 50)).toThrow(/range/);
    });
});
