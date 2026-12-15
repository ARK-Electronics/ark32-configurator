/**
 * ARK boards reset to what ARK ships, not to AM32's generic defaults.
 *
 * ARK32 keeps one production defaults file per board (`factory/*.json` in the
 * ARK32 repo, copied here by `scripts/sync-factory-defaults.sh`), in schema
 * display units, and its factory image encodes them through each field's
 * `factory.key`. This encodes the same values the same way, so Send default
 * config and `ark32-cli defaults` write the page an ESC left the factory with.
 *
 * A file is chosen by the firmware name the ESC reports and its EEPROM layout.
 * Layout 4 runs the ramp exactly and layout 3 scaled it by pack voltage, so the
 * 32.0 file (2.0 %/ms, which flew 1.0) serves layout-3 ESCs and the current one
 * serves layout 4. Any other board, or a layout no file covers, gets the
 * schema's defaults as before.
 */

import type { EscSettings } from './layout';
import { ARK_FACTORY_DEFAULTS } from './factory-defaults.generated';
import { defaultSettings } from './defaults';
import { fromRaw, isPreservedOnDefaults, resolveSchema, type EepromSchema, type SchemaContext, type SchemaField } from './schema';

export interface FactoryDefaults {
    readonly product: string;
    readonly eepromVersion: number;
    readonly settings: Readonly<Record<string, number>>;
}

const FILES: readonly FactoryDefaults[] = ARK_FACTORY_DEFAULTS;

/** The production defaults for `fileName` at `layout`, or null when ARK ships none. */
export function factoryDefaultsFor (fileName: string | null | undefined, layout: number): FactoryDefaults | null {
    return FILES.find(file => file.product === fileName && file.eepromVersion === layout) ?? null;
}

function rawRange (field: SchemaField): { min: number, max: number } {
    const values = field.values?.map(value => value.raw) ?? [];
    const bits = field.size * 8;
    const signed = field.type.startsWith('int');
    const max = field.type === 'bool' ? 1 : 2 ** (bits - (signed ? 1 : 0)) - 1;
    return {
        min: field.raw?.min ?? (values.length > 0 ? Math.min(...values) : (signed ? -(2 ** (bits - 1)) : 0)),
        max: field.raw?.max ?? (values.length > 0 ? Math.max(...values) : max)
    };
}

/**
 * One factory value as a raw byte, by ARK32's rules (`build_factory_image.py`
 * `_encode_field`): a field's disabled sentinel and an out-of-range default
 * sentinel (the 141/102 "off" bytes) pass through, and anything else must
 * round-trip exactly in display units.
 */
export function encodeFactoryValue (field: SchemaField, value: number): number {
    if (field.disabledValue !== undefined && value === field.disabledValue.raw) {
        return value;
    }
    const { min, max } = rawRange(field);
    const sentinel = field.default?.raw;
    if (field.disabledValue !== undefined && typeof sentinel === 'number' &&
        (sentinel < min || sentinel > max) && value === sentinel) {
        return sentinel;
    }
    const raw = Math.round((value - (field.display?.offset ?? 0)) / (field.display?.factor ?? 1));
    if (raw < min || raw > max) {
        throw new RangeError(`${field.name ?? 'field'}: factory value ${value} is out of range`);
    }
    if (Math.abs(fromRaw(field, raw) - value) > 1e-9 * Math.max(1, Math.abs(value))) {
        throw new RangeError(`${field.name ?? 'field'}: factory value ${value} is not representable exactly`);
    }
    return raw;
}

/**
 * Reset values for an ESC: the schema defaults, overlaid with ARK's production
 * values when `fileName` names an ARK board at a layout ARK has a file for.
 * Fields a reset must not write (identity, CAN, read-only, hidden) stay out
 * either way.
 */
export function boardDefaultSettings (
    schema: EepromSchema,
    context: SchemaContext,
    fileName: string | null | undefined
): Partial<EscSettings> {
    const patch = defaultSettings(schema, context);
    const file = factoryDefaultsFor(fileName, context.layout);
    if (!file) {
        return patch;
    }
    for (const [alias, field] of Object.entries(resolveSchema(schema, context).aliases)) {
        const key = field.factory?.key;
        if (!key || isPreservedOnDefaults(field) || field.readOnly || field.hidden) { continue; }
        const value = file.settings[key];
        if (value !== undefined) {
            patch[alias] = encodeFactoryValue(field, value);
        }
    }
    return patch;
}
