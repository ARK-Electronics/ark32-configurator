<template>
  <div class="min-w-[350px]">
    <div class="p-4 grid grid-cols-1 gap-2">
      <div v-if="bridge.enabled" class="text-sm" data-testid="bridge-device">
        Flight controller on this device<span v-if="bridge.status?.simulated"> (simulated)</span>
        <div v-if="bridge.unreachable" class="text-red-500">
          The ESC configurator service on this device is not answering.
        </div>
      </div>
      <div v-else class="flex flex-column gap-2">
        <USelectMenu v-model="serialStore.selectedDevice" class="flex-grow" :disabled="serialStore.hasConnection" :options="serialStore.pairedDevicesOptions" placeholder="Select device" />
        <USelectMenu
          v-model="baudrate"
          class="flex-grow"
          :disabled="serialStore.selectedDevice.id === '-1' || serialStore.hasConnection"
          :options="baudrateOptions"
        />
      </div>
      <div class="flex justify-between gap-2">
        <UButton v-if="!bridge.enabled" size="2xs" @click="requestSerialDevices">
          Port select
        </UButton>
        <UButton v-if="!serialStore.hasConnection" :disabled="(!bridge.enabled && serialStore.selectedDevice.id === '-1') || escStore.isBusy" :loading="escStore.isBusy" size="2xs" @click="connectToDevice">
          Connect
        </UButton>
        <UButton v-else size="2xs" color="red" @click="disconnectFromDevice">
          Disconnect
        </UButton>
      </div>
      <div v-if="bridge.enabled && bridgeNote" class="text-xs text-gray-400 max-w-[350px]" data-testid="bridge-note">
        {{ bridgeNote }}
        <UButton v-if="bridgeCanRelease" size="2xs" variant="link" :padded="false" @click="bridge.release()">
          Resume now
        </UButton>
      </div>
      <div class="flex gap-4 pt-2">
        <div class="flex gap-2 items-center">
          <UIcon name="i-fluent-serial-port-16-filled" dynamic :class="[serialStore.hasConnection ? 'text-green-500' : 'text-red-500']" />
        </div>
        <div v-if="serialStore.hasConnection && escChipCount > 0" class="w-full flex justify-between gap-4">
          <div class="flex gap-2">
            <UChip
              v-for="n of escChipCount"
              :key="n"
              :text="n"
              size="2xl"
              color="blue"
            >
              <UIcon
                name="i-heroicons-cpu-chip-16-solid"
                class="text-xs"
                :class="{
                  'text-green-500': !escStore.escData[n - 1]?.isLoading && !escStore.escData[n - 1]?.isError,
                  'text-orange-500': escStore.escData[n - 1]?.isLoading,
                  'text-red-500': escStore.escData[n - 1]?.isError,
                  'text-white': !escStore.escData[n - 1]
                }"
              />
            </UChip>
          </div>
          <div class="flex gap-2">
            <UButton icon="i-material-symbols-find-in-page-outline" size="2xs" :loading="escStore.isLoading" :disabled="escStore.isBusy" @click="connectToEsc">
              Read
            </UButton>
            <UButton
              icon="i-material-symbols-save"
              color="blue"
              size="2xs"
              :disabled="!isAnySettingsDirty || escStore.isSaving || escStore.isBusy"
              :loading="escStore.isSaving"
              @click="writeConfig"
            >
              Save
            </UButton>
          </div>
        </div>
      </div>
      <div v-if="serialStore.hasConnection && escStore.count > 0" class="flex gap-4 w-full">
        <div class="w-full flex flex-col space-y-2">
          <UButton label="Flash firmware" size="2xs" icon="i-material-symbols-full-stacked-bar-chart" color="teal" @click="flashModalOpen = true" />
          <UButton
            label="Send default config"
            size="2xs"
            icon="i-material-symbols-sim-card-outline"
            color="green"
            @click="applyDefaultConfigModalOpen = true"
          />
        </div>
        <div class="min-w-[112px]">
          <UButton
            label="Save config"
            size="xs"
            icon="i-material-symbols-sim-card-download-outline"
            color="red"
            variant="link"
            @click="saveConfigModalOpen = true"
          />
          <UButton
            label="Apply config"
            size="xs"
            icon="i-material-symbols-upload-file-outline"
            color="violet"
            variant="link"
            @click="applyConfigModalOpen = true"
          />
        </div>
      </div>
      <UModal v-model="flashModalOpen" :prevent-close="escStore.activeTarget > -1">
        <UCard :ui="{ ring: '', divide: 'divide-y divide-gray-100 dark:divide-gray-800' }">
          <template #header>
            <div class="flex items-center justify-between">
              <div class="flex items-center justify-center gap-2 text-xl">
                <UIcon name="i-material-symbols-full-stacked-bar-chart" class="h-8 w-8" />
                <div class="text-2xl">
                  Flash Firmware
                </div>
              </div>
            </div>
          </template>

          <div v-if="true" class="flex flex-col gap-4">
            <UCheckbox
              v-model="ignoreMcuLayout"
              :disabled="isFlashingActive"
              :ui="{
                label: 'text-sm font-medium text-red-700 dark:text-red-500',
              }"
              label="Ignore current mcu layout"
              color="red"
            />
            <UAlert
              v-if="ignoreMcuLayout"
              icon="i-heroicons-exclamation-triangle"
              title="Alert!"
              variant="subtle"
              color="red"
              description="If you flash a wrong mcu type, you will brick the mcu, recovering from this will take some effort!"
            />
            <UCheckbox
              v-model="includePrerelease"
              :disabled="isFlashingActive"
              :ui="{
                label: 'text-sm font-medium text-orange-700 dark:text-orange-500',
              }"
              label="Include prerelease versions"
              color="orange"
            />
            <UAlert
              v-if="includePrerelease"
              icon="i-heroicons-exclamation-triangle"
              title="Be aware!"
              variant="subtle"
              color="orange"
              description="Prerelease or release candidate versions might have bugs, if you encounter issues, please join our discord and report them!"
            />
            <UTabs
              v-model="currentTab"
              :items="flashTabs"
            >
              <template #release>
                <div class="flex flex-col gap-4">
                  <USelectMenu
                    v-model="selectedRelease"
                    searchable
                    searchable-placeholder="Search a release..."
                    :disabled="isFlashingActive"
                    :options="releasesOptions"
                    :loading="status === 'pending'"
                  />
                  <USelectMenu
                    v-model="selectedAsset"
                    searchable
                    searchable-placeholder="Search a hex file..."
                    :options="assets"
                    :disabled="assets?.length === 0 || !ignoreMcuLayout || isFlashingActive"
                    :loading="status === 'pending'"
                  />
                </div>
              </template>
              <template #local>
                <div class="flex flex-col gap-4">
                  <UInput
                    type="file"
                    size="sm"
                    icon="i-heroicons-folder"
                    accept=".hex"
                    :disabled="isFlashingActive"
                    @change="selectFile($event)"
                  />
                  <div v-if="isFlashingActive" class="text-green-500 text-center">
                    Flashing local '{{ fileInput?.name ?? 'UNKNOWN' }}'
                  </div>
                </div>
              </template>
            </UTabs>
            <UFormGroup
              v-if="flashNeedsPackCells"
              label="Battery cells"
              :help="'These ESCs hold a ramp setting from earlier ARK firmware, which scaled it by pack voltage. Firmware with the exact ramp converts it to the rate it actually flew on this pack.' + fcPackCellsMismatch"
            >
              <USelect
                v-model.number="packCells"
                :options="packCellOptions"
                placeholder="Pack size this ESC flies on"
                :disabled="isFlashingActive"
              />
            </UFormGroup>
          </div>
          <div v-else class="text-green-500 text-center">
            Flashing local '{{ fileInput ?? 'UNKNOWN' }}'
          </div>
          <div v-if="serialStore.isFourWay" class="pt-4">
            <div class="text-center mb-2">
              Select ESC(s) to flash:
            </div>
            <div class="w-full text-center flex justify-center gap-2">
              <div
                v-for="n of escStore.selectedEscInfo.length"
                :key="n"
                class="transition-all w-8 h-8 rounded-full text-center border border-gray-500 bg-gray-800 p-1 cursor-pointer"
                :class="{
                  'ring-2 ring-green-500 bg-green-300/30': savingOrApplyingSelectedEscs.includes(n)
                }"
                @click="toggleSavingOrApplyingSelectedEsc(n);"
              >
                {{ n }}
              </div>
            </div>
          </div>
          <template #footer>
            <div class="flex flex-col items-end gap-4">
              <div v-if="escStore.activeTarget === -1" class="flex gap-4">
                <UButton
                  label="Start flash"
                  :loading="downloading"
                  :disabled="
                    escStore.isBusy || downloading ||
                      (savingOrApplyingSelectedEscs.length === 0) ||
                      (currentTab === 0 && (!selectedAsset || selectedAsset === 'NOT FOUND')) ||
                      (currentTab > 0 && !fileInput) ||
                      (flashNeedsPackCells && packCells === undefined)
                  "
                  @click="startModalFlash"
                />
              </div>
              <div v-if="downloading" class="text-green-500">
                {{ escStore.step }}
              </div>
              <div v-if="escStore.activeTarget > -1" class="w-full">
                Flashing ESC #{{ (escStore.activeTarget + 1) }}
                <UProgress
                  :value="progressIsIntermediate ? undefined : (escStore.bytesWritten / escStore.totalBytes) * 100"
                  :indicator="!progressIsIntermediate"
                  animation="carousel"
                />
                <div class="flex justify-center pt-2 text-green-500">
                  <div>{{ escStore.step }}</div>
                </div>
              </div>
            </div>
          </template>
        </UCard>
      </UModal>
      <UModal v-model="applyDefaultConfigModalOpen">
        <UCard :ui="{ ring: '', divide: 'divide-y divide-gray-100 dark:divide-gray-800' }">
          <template #header>
            <div class="flex items-center justify-between">
              <div class="flex items-center justify-center gap-2 text-xl">
                <UIcon name="i-material-symbols-sim-card-outline" class="h-8 w-8" />
                <div class="text-2xl">
                  Apply default config
                </div>
              </div>
            </div>
          </template>
          <div>
            <div class="flex flex-col gap-2">
              <div class="text-center">
                Select ESC(s) to apply:
              </div>
              <div class="w-full text-center flex justify-center gap-2">
                <div
                  v-for="n of escStore.selectedEscInfo.length"
                  :key="n"
                  class="transition-all w-8 h-8 rounded-full text-center border border-gray-500 bg-gray-800 p-1 cursor-pointer"
                  :class="{
                    'ring-2 ring-green-500 bg-green-300/30': savingOrApplyingSelectedEscs.includes(n)
                  }"
                  @click="toggleSavingOrApplyingSelectedEsc(n);"
                >
                  {{ n }}
                </div>
              </div>
            </div>
          </div>
          <template #footer>
            <div class="text-right">
              <UButton color="green" label="Apply" :disabled="savingOrApplyingSelectedEscs.length === 0 || escStore.isBusy || fetchingDefaults" @click="applyDefaultConfig" />
            </div>
          </template>
        </UCard>
      </UModal>
      <UModal v-model="saveConfigModalOpen">
        <UCard :ui="{ ring: '', divide: 'divide-y divide-gray-100 dark:divide-gray-800' }">
          <template #header>
            <div class="flex items-center justify-between">
              <div class="flex items-center justify-center gap-2 text-xl">
                <UIcon name="i-material-symbols-sim-card-download-outline" class="h-8 w-8" />
                <div class="text-2xl">
                  Save current ESC config
                </div>
              </div>
            </div>
          </template>
          <div>
            <div class="flex flex-col gap-2">
              <div class="text-center">
                Select ESC(s) to save:
              </div>
              <div class="w-full text-center flex justify-center gap-2">
                <div
                  v-for="n of escStore.selectedEscInfo.length"
                  :key="n"
                  class="transition-all w-8 h-8 rounded-full text-center border border-gray-500 bg-gray-800 p-1 cursor-pointer"
                  :class="{
                    'ring-2 ring-green-500 bg-green-300/30': savingOrApplyingSelectedEscs.includes(n)
                  }"
                  @click="toggleSavingOrApplyingSelectedEsc(n);"
                >
                  {{ n }}
                </div>
              </div>
            </div>
          </div>
          <template #footer>
            <div class="text-right">
              <UButton label="Download" :disabled="savingOrApplyingSelectedEscs.length === 0" @click="downloadEscConfig" />
            </div>
          </template>
        </UCard>
      </UModal>
      <UModal v-model="applyConfigModalOpen">
        <UCard :ui="{ ring: '', divide: 'divide-y divide-gray-100 dark:divide-gray-800' }">
          <template #header>
            <div class="flex items-center justify-between">
              <div class="flex items-center justify-center gap-2 text-xl">
                <UIcon name="i-material-symbols-sim-card-download-outline" class="h-8 w-8" />
                <div class="text-2xl">
                  Apply ESC config
                </div>
              </div>
            </div>
          </template>
          <div>
            <div class="flex flex-col gap-2">
              <UInput
                ref="applyConfigFile"
                type="file"
                color="primary"
                variant="outline"
                placeholder=".bin"
                @change="selectApplyConfigFile($event)"
              />
              <UFormGroup
                v-if="applyNeedsPackCells"
                label="Battery cells"
                :help="'This file holds a ramp setting from earlier ARK firmware, which scaled it by pack voltage. These ESCs run the ramp exactly, so it is converted to the rate it actually flew on this pack.' + fcPackCellsMismatch"
              >
                <USelect
                  v-model.number="packCells"
                  :options="packCellOptions"
                  placeholder="Pack size this ESC flies on"
                  :disabled="escStore.isBusy"
                />
              </UFormGroup>
              <div class="text-center">
                Select ESC(s) to apply:
              </div>
              <div class="w-full text-center flex justify-center gap-2">
                <div
                  v-for="n of escStore.selectedEscInfo.length"
                  :key="n"
                  class="transition-all w-8 h-8 rounded-full text-center border border-gray-500 bg-gray-800 p-1 cursor-pointer"
                  :class="{
                    'ring-2 ring-green-500 bg-green-300/30': savingOrApplyingSelectedEscs.includes(n)
                  }"
                  @click="toggleSavingOrApplyingSelectedEsc(n);"
                >
                  {{ n }}
                </div>
              </div>
            </div>
          </div>
          <template #footer>
            <div class="text-right">
              <UButton
                label="Apply"
                :disabled="savingOrApplyingSelectedEscs.length === 0 || escStore.isBusy || !applyConfigImage ||
                  (applyNeedsPackCells && packCells === undefined)"
                @click="applyConfig"
              />
            </div>
          </template>
        </UCard>
      </UModal>
    </div>
  </div>
</template>

<script setup lang="ts">
import {
    MAX_PACK_CELLS,
    MIN_PACK_CELLS,
    SCALED_RAMP_FIRMWARE_MAJORS,
    SCALED_RAMP_LAYOUT,
    describeRampMigration,
    needsRampMigration,
    plausibleFcPackCells
} from 'am32-core/eeprom/ramp-migration';
import { factoryDefaultsFor } from 'am32-core/eeprom/factory-defaults';
import { pageState } from 'am32-core/eeprom/page-state';
import { findFirmwareAsset } from 'am32-core/releases';
import db from '~/src/db';
import { NO_DEVICE } from '~/stores/serial';
import { apiPath, bridgeSocketUrl } from '~/utils/api-path';

/**
 * UI and store mirroring only.
 *
 * Everything this component used to do on the wire -- MSP framing, the 4-way
 * retry loop, the 4.5 s ArduPilot wait, the enumerate loop, the flash page walk --
 * now lives in `Am32Session` and is reached through `useEscSession`. That is
 * block 5 of issue #3: the app becomes a thin client so the `ark32-cli` can drive
 * the same code. If you find yourself needing a protocol constant or a
 * millisecond number in this file, it belongs in `packages/am32-core`.
 */
const toast = useToast();
const serialStore = useSerialStore();
const escStore = useEscStore();
const { logError } = useLogStore();
const escSession = useEscSession();
const bridge = useBridgeStore();

/**
 * What the bridge is doing to the device's other users of the port. Connecting
 * stops its MAVLink router, so a ground station loses the vehicle until the
 * claim is given back.
 */
const now = useNow({ interval: 1000 });
const bridgeNote = computed(() => {
    const status = bridge.status;
    if (!status || status.simulated) {
        return '';
    }
    if (status.connected) {
        return 'MAVLink on this device is paused while you are connected.';
    }
    if (status.claimed && status.releaseAt !== null) {
        const seconds = Math.max(0, Math.ceil((status.releaseAt - now.value.getTime()) / 1000));
        return `MAVLink on this device resumes in ${seconds} s.`;
    }
    if (status.claimed) {
        // Between the last client leaving and the release: on PX4 this waits out
        // the reboot that ends the session, then sets SYS_USB_AUTO back to 2.
        return 'MAVLink on this device resumes shortly.';
    }
    return 'Connecting pauses MAVLink on this device (ground stations lose the vehicle) until you disconnect.';
});
const bridgeCanRelease = computed(() => !!bridge.status?.claimed && !bridge.status.connected && !serialStore.hasConnection);

// PX4 boards with ESC passthrough (`esc_4way`) enumerate as ARK (0x3185), Auterion's
// FMU-v6XRT builds (0x3643) and NXP (0x1FC9); ArduPilot and Betaflight use 0x1209 and 0x0483.
const usbFCVendorIds = [0x0483, 0x2E3C, 0x2E8A, 0x1209, 0x26AC, 0x27AC, 0x2DAE, 0x3162, 0x35A7, 0x3185, 0x3643, 0x1FC9];
const flashModalOpen = ref(false);
const applyDefaultConfigModalOpen = ref(false);
const saveConfigModalOpen = ref(false);
const applyConfigModalOpen = ref(false);
const fileInput = ref<File | null>(null);
const currentTab = ref(0);
const applyConfigFile = ref();
const applyConfigImage = ref<Uint8Array | null>(null);

const selectedRelease = ref('');
const selectedAsset = ref('');
const ignoreMcuLayout = ref(false);
const includePrerelease = ref(false);
const savingOrApplyingSelectedEscs = ref<number[]>([]);
const isFlashingActive = computed(() => escStore.activeTarget > -1);

/**
 * Pack size for the ARK layout-3 -> 4 ramp migration
 * (`am32-core/eeprom/ramp-migration`).
 *
 * Asked whenever a selected ESC holds a page earlier ARK firmware wrote, because
 * the hex has not been downloaded yet when the dialog opens. The session migrates
 * only if the hex declares layout 4, and ignores the value for any other flash.
 * Apply config asks too, when its file holds such a page and a selected ESC runs
 * layout 4. Pre-filled from the FC's battery report, except ArduPilot's, which is
 * a guess from pack voltage that calls a charged 6S 7S, so there the pilot picks.
 * A count that doesn't fit the voltage the FC reports beside it isn't pre-filled
 * either, and the dialog says why.
 */
const packCells = ref<number | undefined>(undefined);
const packCellOptions = Array.from(
    { length: MAX_PACK_CELLS - MIN_PACK_CELLS + 1 },
    (_, i) => ({ label: `${i + MIN_PACK_CELLS}S`, value: i + MIN_PACK_CELLS })
);
const flashNeedsPackCells = computed(() => savingOrApplyingSelectedEscs.value.some((n) => {
    const settings = escStore.escData[n - 1]?.data?.settings;
    return settings?.LAYOUT_REVISION === SCALED_RAMP_LAYOUT &&
        SCALED_RAMP_FIRMWARE_MAJORS.includes(settings?.MAIN_REVISION as number);
}));
const applyNeedsPackCells = computed(() => {
    const image = applyConfigImage.value;
    return !!image && savingOrApplyingSelectedEscs.value.some(n =>
        needsRampMigration(image, escStore.escData[n - 1]?.data?.settings?.LAYOUT_REVISION as number ?? null));
});
const fcPackReport = computed(() => serialStore.fc?.variant === 'ardupilot' ? null : (serialStore.fc?.battery ?? null));
const fcPackCellsMismatch = computed(() => {
    const battery = fcPackReport.value;
    if (!battery || battery.cells === 0 || plausibleFcPackCells(battery.cells, battery.voltage) !== undefined) {
        return '';
    }
    return ` The flight controller reports ${battery.cells} cell(s) at ${battery.voltage.toFixed(1)} V, which can't both be right, so pick the pack size.`;
});
const prefillPackCells = (open: boolean) => {
    const battery = fcPackReport.value;
    const cells = battery ? plausibleFcPackCells(battery.cells, battery.voltage) : undefined;
    if (open && packCells.value === undefined && cells !== undefined) {
        packCells.value = cells;
    }
};
watch(flashModalOpen, prefillPackCells);
watch(applyConfigModalOpen, (open) => {
    prefillPackCells(open);
    if (!open) {
        applyConfigImage.value = null;
    }
});
/**
 * True while a release hex is being fetched.
 *
 * The old code faked this by setting `escStore.activeTarget = 0` before the fetch,
 * which locked the modal shut -- and left it locked for good if the download
 * failed. A download is cancellable; what it must not allow is a second Start
 * flash click, which is what this disables.
 */
const downloading = ref(false);

/** Same idea for the apply-defaults modal's catalog fetch. */
const fetchingDefaults = ref(false);

const progressIsIntermediate = computed(() => !['Writing', 'Verifying'].includes(escStore.step));

/**
 * How many ESC chips to show.
 *
 * `motorCount` is `MSP_MOTOR_CONFIG` byte 6; `expectedCount` is the
 * `MSP_SET_PASSTHROUGH` reply, i.e. how many channels the FC will actually let us
 * address. They are different numbers and on Betaflight they can disagree, so the
 * row is sized by whichever is largest rather than by the one that happens to be
 * populated.
 */
const escChipCount = computed(() => Math.max(
    serialStore.motorCount,
    escStore.expectedCount,
    escStore.escData.length
));

const { data, status } = useAsyncData('get-releases', () => useFetch(`/api/files?filter=releases${includePrerelease.value ? '&prereleases' : ''}`), {
    watch: [includePrerelease]
});

const releases = computed(() => {
    const tmp = data.value?.data as unknown as { data: BlobFolder[] };
    return tmp?.data ?? [];
});

const assets = computed(() => (releases.value?.[0]?.children.find(c => c.name === selectedRelease.value)?.files.map(f => f.name)));

const releasesOptions = computed(() => {
    return (releases.value?.[0]?.children.map(c => c.name) ?? []).sort((a, b) => b.localeCompare(a));
});

const flashTabs = computed(() => [
    { label: 'Release', disabled: isFlashingActive.value, slot: 'release' },
    { label: 'Local', disabled: isFlashingActive.value, slot: 'local' }
]);

watch(releasesOptions, (d) => {
    if (!selectedRelease.value && d?.length > 0) {
        setTimeout(() => {
            selectedRelease.value = d[0];
        }, 200);
    }
});

watch(includePrerelease, (b, a) => {
    if (b !== a) {
        selectedAsset.value = '';
        selectedRelease.value = '';
    }
});

const toggleSavingOrApplyingSelectedEsc = (n: number) => {
    if (savingOrApplyingSelectedEscs.value.includes(n)) {
        savingOrApplyingSelectedEscs.value = [
            ...savingOrApplyingSelectedEscs.value.filter(num => num !== n)
        ];
    } else {
        savingOrApplyingSelectedEscs.value.push(n);
    }
};

watchEffect(() => {
    if (assets.value && escStore.escData.length > 0) {
        // Matched on the asset-name prefix, not on a name rebuilt from the
        // tag: the rolling `nightly` prerelease carries version-named assets
        // (`ARK32_ARK_4IN1_F051_3.0.3.hex`), so tag-derived exact names come
        // out as NOT FOUND for every board. Shared with `ark32-cli flash
        // --release` via am32-core/releases.
        const fileName = escStore.firstValidEscData?.data.meta.am32.fileName;
        const match = fileName
            ? findFirmwareAsset(assets.value.map(name => ({ name })), fileName)
            : null;
        selectedAsset.value = match?.name ?? 'NOT FOUND';
    }
});

const isAnySettingsDirty = computed(() => escStore.escData.some(e => e.data?.settingsDirty));

const baudrateOptions = ref([
    '1000000',
    '500000',
    '256000',
    '115200',
    '57600',
    '38400',
    '19200',
    '14400',
    '9600'
]);

const baudrate = ref('115200');

const requestSerialDevices = async () => {
    const port = await navigator.serial.requestPort({
        filters: usbFCVendorIds.map(id => ({ usbVendorId: id }))
    });
    await fetchPairedDevices();
    // The chooser is the only place the user can tell ports that share a
    // VID:PID apart, so take exactly the one picked there.
    serialStore.selectPort(port);
};

const fetchPairedDevices = async () => {
    const pairedDevices: SerialPort[] = await navigator.serial.getPorts();
    serialStore.addSerialDevices(pairedDevices);

    if (pairedDevices.length > 0) {
        if (serialStore.selectedDevice.id === NO_DEVICE.id) {
            serialStore.selectDefaultDevice();
        }
    } else {
        // The browser has forgotten the port. Tear the session down rather than
        // just clearing the flags, or the transport keeps its reader.
        if (serialStore.hasConnection) {
            await escSession.disconnect();
        }
        serialStore.selectedDevice = { ...NO_DEVICE };
    }
};

if (bridge.enabled) {
    bridge.refresh();
    useIntervalFn(() => bridge.refresh(), 2000);
} else {
    fetchPairedDevices();

    useIntervalFn(() => {
        fetchPairedDevices();
    }, 500);
}

const connectToDevice = async () => {
    const router = useRouter();
    if (!router.currentRoute.value.fullPath.startsWith('/configurator')) {
        router.push({
            path: '/configurator'
        });
    }

    if (bridge.enabled) {
        // A USB CDC port ignores the baud rate, and the bridge opens it at this one.
        await escSession.connect({ bridge: bridgeSocketUrl() }, 115200);
        await bridge.refresh();
        return;
    }

    const port = serialStore.selectedPort();
    if (!port) {
        logError('Serial port not found');
        return;
    }

    // One call: the session opens the port, probes MSP immediately and only sits
    // out ArduPilot's MAVLink idle window if it has to. The unconditional 4.5 s
    // wait every connect used to pay was audit item H.
    await escSession.connect(port, +baudrate.value, () => requestSerialDevices().catch(() => undefined));
};

const disconnectFromDevice = async () => {
    await escSession.disconnect();
    // Done with the flight controller, so its MAVLink router can have the port
    // back now rather than after the bridge's grace period.
    await bridge.release();
};

/**
 * Read every ESC, then apply the two recovery policies the app has always had.
 *
 * Both used to sit below an enumerate loop that dereferenced `.data` on channels
 * that had failed, so one dead ESC threw a `TypeError` out of this handler and
 * neither policy ran at all (audit item **B**). They now only ever look at
 * channels that came back.
 */
const connectToEsc = async () => {
    const results = await escSession.readAll();
    if (results.length === 0) {
        return;
    }

    const healthy = escStore.escData.filter(e => !e.isError && e.data);

    // A fresh or half-flashed ESC: an EEPROM page that is all 0xFF or all zero. An
    // erased page stops being all 0xFF once the firmware's first boot stamps its
    // version, but its boot byte stays erased (`am32-core/eeprom/page-state`).
    const isBlank = (buffer: Uint8Array) =>
        buffer.length === 0 ||
        buffer.every(b => b === 0xFF) ||
        buffer.reduce((acc, cur) => acc + cur, 0) === 0 ||
        pageState(buffer) === 'unconfigured';

    // Only the blank ESCs are reset: the others hold settings someone chose.
    const blank = escStore.escData
        .map((e, i) => (!e.isError && e.data && isBlank(e.data.settingsBuffer) ? i + 1 : 0))
        .filter(n => n > 0);
    if (blank.length > 0) {
        toast.add({
            title: 'Error',
            color: 'red',
            description: `Found empty settings on ESC ${blank.join(', ')}, flashing default settings now!`
        });

        savingOrApplyingSelectedEscs.value = blank;
        await applyDefaultConfig();
        return;
    }

    // AM32 2.19 shipped with a TIMING_ADVANCE that means something different from
    // what it meant before, so a value carried over from an older EEPROM is wrong.
    const needsTimingFix = healthy.filter(e =>
        e.data.settings.MAIN_REVISION === 2 && e.data.settings.SUB_REVISION === 19 &&
        (e.data.settings.TIMING_ADVANCE as number) < 10);

    if (needsTimingFix.length > 0) {
        for (const esc of needsTimingFix) {
            esc.data.settings.TIMING_ADVANCE = 16;
            esc.data.settingsDirty = true;
        }
        if (await escSession.saveDirtySettings()) {
            toast.add({
                title: 'Info',
                color: 'blue',
                description: 'Eeprom upgraded. Adjusted settings, saved and applied!'
            });
        }
    }
};

const writeConfig = async () => {
    await escSession.saveDirtySettings();
};

const selectFile = (event: Event | FileList) => {
    if (event instanceof Event && event.target instanceof HTMLInputElement && event.target.files?.[0]) {
        fileInput.value = event.target.files[0];
    } else if (event instanceof FileList) {
        fileInput.value = event[0];
    }
};

const startModalFlash = async () => {
    if (currentTab.value === 0) {
        const url = releases.value?.[0]?.children.find(c => c.name === selectedRelease.value)?.files.find(f => f.name === selectedAsset.value)?.url;
        if (!url) {
            return;
        }

        downloading.value = true;
        escStore.step = 'Downloading firmware';
        try {
            const cached = await db.downloads.where('url').equals(url).first();
            if (cached) {
                downloading.value = false;
                await startFlash(cached.text);
                return;
            }

            const text = await (await fetch(apiPath(url))).text();
            await db.downloads.add({ url, text });
            await startFlash(text);
        } catch (error: any) {
            // A download that fails must not leave the modal locked, which is the
            // same defect as audit item G one step earlier in the path.
            toast.add({
                title: 'Download failed',
                color: 'red',
                description: error.message
            });
        } finally {
            downloading.value = false;
            if (escStore.activeTarget === -1) {
                escStore.step = '';
            }
        }
    } else if (currentTab.value === 1 && fileInput.value) {
        await startFlash(await fileInput.value.text());
    }
};

/**
 * Flash the selected ESCs.
 *
 * The MCU-layout check that used to live here is inside `session.flash()` now,
 * where it compares the hex against the *target* channel's own firmware name
 * rather than against ESC #1's. `ignoreMcuLayout` is the caller's opt-out.
 *
 * A failure surfaces as a toast and releases the modal instead of wedging it open
 * -- audit item **G**. The release happens in `useEscSession.flashTargets`'s
 * `finally`, so it cannot be forgotten by a call site.
 */
const startFlash = async (hexString: string) => {
    const targets = savingOrApplyingSelectedEscs.value.map(n => n - 1);
    const flashed = await escSession.flashTargets(hexString, targets, {
        allowMcuMismatch: ignoreMcuLayout.value,
        ...(packCells.value === undefined ? {} : { packCells: packCells.value })
    });

    if (!flashed) {
        return;
    }

    flashModalOpen.value = false;
    toast.add({
        title: 'Success',
        color: 'green',
        description: `Flashed ${targets.length} ESC(s)`
    });

    // Read before connectToEsc() replaces each record with a plain re-read.
    const migration = targets
        .map(target => escStore.escData[target]?.data?.rampMigration)
        .find(report => report !== undefined);
    if (migration) {
        // Nuxt UI ids a toast by the millisecond and drops one whose id exists, so
        // without its own id this one vanishes behind the success toast above.
        toast.add({
            id: `ramp-migration-${Date.now()}`,
            title: 'Ramp setting converted',
            color: 'blue',
            timeout: 0,
            description: describeRampMigration(migration)
        });
    }

    // The session already re-read each ESC it flashed; this re-runs the fresh-EEPROM
    // and 2.19 recovery policies over the whole board, which is what the old flash
    // path did by calling straight back into the read handler.
    await connectToEsc();
};

/**
 * The catalog's per-board default settings image, or null if it is out of reach.
 *
 * Two hops because the endpoint hands back a presigned URL rather than bytes. Both
 * hops are status-checked: with no MinIO configured the route answers 503, and the
 * old code fed that error body to `fetch()` as a URL, which threw out of the click
 * handler. A null here is not a failure -- the session falls back to AM32's own
 * built-in defaults.
 */
const fetchDefaultSettingsImage = async (
    fileName: string | null,
    version: number
): Promise<Uint8Array | null> => {
    try {
        const url = await fetch(apiPath(`/api/eeprom/${fileName}?version=${version}`)).then((res) => {
            if (res.status === 200) {
                return res.text();
            }
            return fetch(apiPath(`/api/eeprom/DEFAULT?version=${version}`))
                .then(fallback => (fallback.status === 200 ? fallback.text() : null));
        });
        if (!url) {
            return null;
        }
        // The presigned URL can fail on its own -- a missing object, an expired
        // signature, an S3 error document. Without this check that error body would
        // *become* the default settings image: decoded, written to the ESC, and then
        // verified, because it was written faithfully.
        const response = await fetch(url);
        if (!response.ok) {
            return null;
        }
        const bytes = await response.arrayBuffer();
        return new Uint8Array(bytes);
    } catch {
        return null;
    }
};

/**
 * Reset the selected ESCs to defaults.
 *
 * The decoding, the melody and the "which fields does a reset write" question all
 * live in `session.applyDefaults` now. That last one was a real bug here: the app
 * staged *every* field it decoded from the default file, so a reset also wrote the
 * boot byte, the layout revision and the firmware version -- and a layout revision
 * of 3 on an older ESC makes its firmware skip its own migration.
 */
const applyDefaultConfig = async () => {
    const first = escStore.firstValidEscData?.data;
    if (!first) {
        return;
    }

    // An ARK board's factory defaults ship with the app, so the session applies
    // them without asking the catalog. For other boards, the catalog holds layout
    // 2 and 3 images and the session decodes the image at the ESC's own layout.
    // A layout-3 image on a layout-4 ESC would carry a voltage-scaled ramp into
    // firmware that runs it exactly, so anything past layout 3 takes the
    // built-in defaults, which resolve at the ESC's layout.
    const layout = first.settings.LAYOUT_REVISION as number;
    const arkBoard = factoryDefaultsFor(first.meta.am32.fileName, layout) !== null;

    // `escStore.isBusy` only covers the session call, so without this the button
    // stays live for the whole fetch and a second click costs a wasted round trip
    // and a "Busy" toast. Block 5's review found the same shape one step along this
    // path, in the flash modal's release download.
    let image: Uint8Array | null = null;
    if (layout <= 3 && !arkBoard) {
        fetchingDefaults.value = true;
        try {
            image = await fetchDefaultSettingsImage(first.meta.am32.fileName, layout);
        } finally {
            fetchingDefaults.value = false;
        }
    }

    if (!image && !arkBoard) {
        // Visible rather than silent: these are AM32's defaults, not necessarily
        // this board's, and a user whose catalog is misconfigured should know.
        toast.add({
            title: 'Using built-in defaults',
            color: 'orange',
            description: 'The firmware catalog did not have a default for this board.'
        });
    }

    if (!await escSession.applyDefaults(savingOrApplyingSelectedEscs.value, image ?? undefined)) {
        return;
    }

    applyDefaultConfigModalOpen.value = false;
};

const downloadEscConfig = () => {
    for (const n of savingOrApplyingSelectedEscs.value) {
        const buffer = escStore.escData[n - 1]?.data?.settingsBuffer;
        if (!buffer) {
            continue;
        }
        const blob = new Blob([buffer.buffer as ArrayBuffer], {
            type: 'application/octet-stream'
        });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `esc${n}_config.bin`;
        link.click();
        URL.revokeObjectURL(link.href);
    }
};

const selectApplyConfigFile = async (files: FileList | Event) => {
    const list = files instanceof Event ? (files.target as HTMLInputElement | null)?.files : files;
    const file = list?.[0];
    applyConfigImage.value = file ? new Uint8Array(await file.arrayBuffer()) : null;
};

const applyConfig = async () => {
    if (!applyConfigImage.value) {
        return;
    }

    const applied = await escSession.applySettings(applyConfigImage.value, savingOrApplyingSelectedEscs.value, {
        ...(packCells.value === undefined ? {} : { packCells: packCells.value })
    });
    if (!applied) {
        return;
    }

    applyConfigFile.value.input.value = '';
    applyConfigModalOpen.value = false;
};
</script>
