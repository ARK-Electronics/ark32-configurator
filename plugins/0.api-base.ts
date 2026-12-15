import { setApiBase } from '~/utils/api-path';

// Numbered so it runs before the plugins that fetch at start-up.
export default defineNuxtPlugin(() => {
    setApiBase(useRuntimeConfig().app.baseURL);
});
