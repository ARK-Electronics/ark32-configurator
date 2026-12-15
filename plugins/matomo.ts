import VueMatomo from 'vue-matomo';

export default defineNuxtPlugin((nuxtApp) => {
    // A companion computer's copy is often offline and is the customer's own
    // equipment, so it reports nothing anywhere.
    if (useRuntimeConfig().public.deviceBridge) {
        return;
    }
    nuxtApp.vueApp.use(VueMatomo, {
        host: 'https://matomo.am32.ca',
        router: useRouter(),
        siteId: 1
    });
});
