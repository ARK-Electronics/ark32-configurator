/**
 * am32-core — the transport-agnostic protocol core.
 *
 * Framing (MSP + 4-way), eeprom codec, mcu/hex handling, the link layer with
 * its injectable clock, and Am32Session on top. Design and audit trail: issue #3.
 *
 * Everything here is importable both as a whole (`am32-core`) and by module
 * (`am32-core/framing/msp`). Vue components must use the session layer only --
 * an ESLint `no-restricted-imports` rule enforces it.
 */

export {
    EEPROM_SIZE,
    EepromLayout,
    NUMBER_ARRAY_FIELDS
} from './eeprom/layout';
export type {
    EepromField,
    EepromLayoutField,
    EepromLayoutKeys,
    EepromLayoutValues,
    EscSettings,
    McuSettings
} from './eeprom/layout';

export { decode, encode, decodeSettings, encodeSettings, patchSettings } from './eeprom/codec';

export {
    EXACT_RAMP_LAYOUT,
    FULL_CHARGE_CELL_VOLTS,
    MAX_PACK_CELLS,
    MIN_PACK_CELLS,
    SCALED_RAMP_FIRMWARE_MAJORS,
    SCALED_RAMP_LAYOUT,
    applyRampMigration,
    describeRampMigration,
    formatRampRaw,
    migrateScaledRamp,
    needsRampMigration,
    scaledRampRates
} from './eeprom/ramp-migration';
export type { RampMigrationReport, RampRates } from './eeprom/ramp-migration';

export {
    MSP_COMMANDS,
    MSP_JUMBO_FRAME_SIZE_LIMIT,
    MSP_V1_MAX_COMMAND,
    MspFrameError,
    MspParser,
    crc8DvbS2Data,
    encodeMspCommand,
    encodeMspV1,
    encodeMspV2,
    isCompleteMspFrame,
    isMspRequest,
    mspFrameLength,
    parseMspResponse
} from './framing/msp';
export type {
    MspDirection,
    MspFrame,
    MspFrameErrorReason,
    MspVersion,
    ParseMspResponseOptions
} from './framing/msp';

export {
    FOUR_WAY_ACK,
    FOUR_WAY_COMMANDS,
    FOUR_WAY_LOCAL_ESCAPE,
    FOUR_WAY_MAX_PARAMS,
    FOUR_WAY_REMOTE_ESCAPE,
    FOUR_WAY_REQUEST_OVERHEAD,
    FOUR_WAY_RESPONSE_OVERHEAD,
    FourWayFrameError,
    crc16Xmodem,
    crc16XmodemUpdate,
    encodeFourWayRequest,
    encodeFourWayResponse,
    isCompleteFourWayFrame,
    isCompleteFourWayRequest,
    parseFourWayRequest,
    parseFourWayResponse
} from './framing/fourway';
export type { FourWayFrameErrorReason, FourWayRequest, FourWayResponse } from './framing/fourway';

export { Mcu, createMcuInfo } from './mcu';
export type { EscData, McuInfo, McuVariant } from './mcu';

export { fillImage, parseHex } from './hex';
export type { Hex, HexData } from './hex';

export type { Transport } from './transport';

export { VirtualClock, createSystemClock } from './clock';
export type { Clock, ClockTimer, TimerHost } from './clock';

export { Link, LinkError } from './link/link';
export type {
    LinkErrorReason,
    LinkOptions,
    LinkProbe,
    LinkRequestOptions,
    LinkStats,
    LinkValidator
} from './link/link';

export {
    DEFAULT_TIMEOUT_POLICY,
    HOST_LINK_BAUD,
    HOST_MARGIN_MS,
    MSP_PASSTHROUGH_MS,
    SOFT_SERIAL_BAUD,
    TIMEOUT_FLOORS,
    TimeoutPolicy,
    wireMs
} from './link/timeout-policy';
export type { FcVariant, TimeoutPolicyOptions } from './link/timeout-policy';

export { SessionError, causedBySessionError, describeError } from './errors';
export type { SessionErrorReason } from './errors';

export { SessionEmitter } from './events';
export type {
    EscEvent,
    LogEvent,
    LogLevel,
    MotorTestPhase,
    MotorTestStatus,
    ProgressEvent,
    SessionEventName,
    SessionEvents,
    SessionListener,
    SessionState,
    StateEvent
} from './events';

export { decodeBytes, decodeBytesZ } from './text';

export {
    DEFAULT_FIRMWARE_OWNER,
    DEFAULT_FIRMWARE_REPO,
    FIRMWARE_ASSET_PREFIX,
    LEGACY_FIRMWARE_ASSET_PREFIX,
    findFirmwareAsset,
    firmwareAssetName,
    firmwareVersionFromTag
} from './releases';
export type { NamedAsset } from './releases';

export {
    EEPROM_LAYOUT_TAG_PATTERN,
    FIRMWARE_NAME_PATTERN,
    FIRMWARE_VERSION_PATTERN,
    formatEscFirmwareVersion,
    parseEepromLayoutTag,
    parseFirmwareNameRegion
} from './firmware-version';
export type { ParsedFirmwareNameRegion } from './firmware-version';

export {
    ARDUPILOT_QUIRKS,
    BETAFLIGHT_QUIRKS,
    GENERIC_QUIRKS,
    quirksForFcVariantId,
    quirksForVariant
} from './fc/quirks';
export type { FcQuirks, MspInPassthrough } from './fc/quirks';

export { MOTOR_KEEPALIVE_MS, MOTOR_THROTTLE_MAX, MotorTest } from './fc/motor-test';
export type { MotorTestOptions } from './fc/motor-test';

export { MspSession } from './fc/msp-session';
export type { FcApiVersion, FcBattery, FcInfo, MspSessionOptions } from './fc/msp-session';

export {
    FOUR_WAY_DEFAULT_RETRIES,
    FOUR_WAY_INIT_RETRIES,
    FourWaySession
} from './esc/fourway-session';
export type { FourWayCommandOptions, FourWaySessionOptions } from './esc/fourway-session';

/** The one public API. Everything above is what it is built out of. */
export { Am32Session } from './session';
export type { Am32SessionOptions, EscResult, FlashOptions, WriteSettingsResult } from './session';

export * from './eeprom/schema';
export * from './eeprom/schema-loader';
