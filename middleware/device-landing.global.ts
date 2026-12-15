// A companion computer serves the configurator alone, so its landing page is the
// configurator rather than the hosted site's front page.
export default defineNuxtRouteMiddleware((to) => {
    if (to.path === '/' && useRuntimeConfig().public.deviceBridge) {
        return navigateTo('/configurator', { replace: true });
    }
});
