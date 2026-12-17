import { fileURLToPath } from 'node:url';

/**
 * The copy `ark32-cli serve` ships to companion computers: `yarn generate:device`.
 * Served under `/ark32-configurator/` (set through NUXT_APP_BASE_URL), offline more often than
 * not, and talking to the flight controller through the bridge rather than Web
 * Serial. Nothing here changes the hosted site's build.
 */
const deviceBuild = process.env.ARK32_DEVICE_BUILD === '1';

// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
    // The protocol core is consumed straight from TypeScript source rather than
    // a build artifact, so there is no build step to forget and no stale dist to
    // debug. `transpile` is what makes Vite compile it instead of treating a
    // workspace symlink as a prebuilt dependency.
    alias: {
        'am32-core': fileURLToPath(new URL('./packages/am32-core/src', import.meta.url)),
        'am32-web': fileURLToPath(new URL('./packages/am32-web/src', import.meta.url)),
        'am32-ws': fileURLToPath(new URL('./packages/am32-ws/src', import.meta.url))
    },

    build: {
        transpile: ['am32-core', 'am32-web', 'am32-ws']
    },

    devtools: {
        enabled: true,

        timeline: {
            enabled: true
        }
    },

    typescript: {
        shim: false,
        typeCheck: true,
        // `yarn build:device` leaves a built UI and its own node_modules here.
        tsConfig: { exclude: ['../packages/ark32-cli/dist'] }
    },

    nitro: {
        storage: {
            uploads: {
                driver: 'fs',
                base: './public/uploads'
            }
        }
    },

    ssr: false,

    // Fail if the requested port is taken (avoids silent move to 3001 and a
    // confused ./run.sh health check).
    vite: {
        server: {
            strictPort: true
        }
    },

    runtimeConfig: {
        public: {
            deviceBridge: deviceBuild
        },
        redis: { // Default values
            host: '',
            port: 6379
            /* other redis connector options */
        },
        // Empty defaults so Nitro does not bake local/docker credentials into the build.
        // Override at runtime with NUXT_REDIS_HOST / MYSQL_* / DATABASE_URL env vars.
        mariadb: {
            host: '',
            port: 3306,
            user: '',
            password: '',
            database: ''
        }
    },

    modules: [
        '@vite-pwa/nuxt',
        'nuxt-svgo',
        'dayjs-nuxt',
        '@nuxt/ui',
        '@pinia/nuxt',
        '@vueuse/nuxt',
        ['@nuxtjs/google-fonts', {
            families: {
                Roboto: true,
                'Nunito Sans': true
            }
        }],
        '@nuxt/content',
        '@nuxt/image'
    ],

    pinia: {
        storesDirs: ['./stores/**']
    },

    colorMode: {
        preference: 'dark'
    },

    svgo: {
        autoImportPath: false,
        explicitImportsOnly: true
    },

    // The device copy bundles the icons it uses: the icon API is on the internet,
    // which a drone in a field is not.
    ...(deviceBuild
        ? {
            icon: {
                clientBundle: {
                    scan: true,
                    // Names the scan cannot see: built at runtime (EscView's
                    // channel counters) or Nuxt UI's own defaults.
                    icons: [
                        ...Array.from({ length: 8 }, (_, i) => `material-symbols:counter-${i + 1}-outline`),
                        ...['arrow-path', 'chevron-down', 'chevron-up', 'chevron-left', 'chevron-right', 'x-mark', 'check', 'minus', 'magnifying-glass']
                            .map(name => `heroicons:${name}-20-solid`)
                    ],
                    sizeLimitKb: 0
                }
            }
        }
        : {}),

    pwa: {
        // A service worker would keep serving the old shell after an ARK-OS
        // upgrade; a device's copy is already local.
        disable: deviceBuild,
        registerType: 'autoUpdate',
        manifest: {
            id: '/',
            name: 'ARK32 configurator',
            short_name: 'ARK32CONF',
            theme_color: '#000000',
            description: 'Configurator for the ESC firmware ARK32',
            icons: [
                {
                    src: 'assets/images/ark32-logo.png',
                    sizes: '848x848',
                    type: 'image/png'
                },
                {
                    src: 'assets/images/192x192.png',
                    sizes: '192x192',
                    type: 'image/png'
                },
                {
                    src: 'assets/images/144x144.png',
                    sizes: '144x144',
                    type: 'image/png',
                    purpose: 'any'
                },
                {
                    src: 'assets/images/96x96.png',
                    sizes: '96x96',
                    type: 'image/png',
                    purpose: 'any'
                }
            ],
            screenshots: [
                {
                    src: 'assets/images/screenshot1.png',
                    sizes: '1742x918',
                    type: 'image/png',
                    form_factor: 'wide',
                    label: '4in1 ESC'
                },
                {
                    src: 'assets/images/screenshot1.png',
                    sizes: '1742x918',
                    type: 'image/png',
                    form_factor: 'narrow',
                    label: '4in1 ESC'
                }
            ]
        },
        // workbox: {
        //    globPatterns: ['**/*.{js,css,html,png,svg,ico}'],
        //    navigateFallback: '/'
        // },
        client: {
            installPrompt: true,
            // you don't need to include this: only for testing purposes
            // if enabling periodic sync for update use 1 hour or so (periodicSyncForUpdates: 3600)
            periodicSyncForUpdates: 3600
        },
        devOptions: {
            enabled: true,
            suppressWarnings: true,
            navigateFallbackAllowlist: [/^\/$/],
            type: 'module'
        }
    },

    compatibilityDate: '2024-09-16'
});
