/**
 * Which device the bridge opens, decided at each connect rather than at start-up.
 *
 * A flight controller re-enumerates whenever it reboots, and a PX4 session starts
 * with exactly that, so a path resolved once would go stale mid-session. The
 * pattern is a glob over one directory -- `/dev/serial/by-id/*ARK*-if00` -- and
 * the exclusions keep a bootloader's port out of it: during a reboot the
 * bootloader enumerates under a name that matches the same glob (PX4's
 * `ARK_BL_FMU_v6X.x`, ArduPilot's `ARK_PI6X-BL`), and MSP sent to a bootloader is
 * at best ignored.
 */

import { basename, dirname, join } from 'node:path';

export interface DeviceFs {
    readdir(path: string): Promise<string[]>
    exists(path: string): Promise<boolean>
}

const GLOB_CHARS = /[*?[]/;

/** `*` and `?` within one path segment, everything else literal. */
export function globToRegExp (glob: string): RegExp {
    let source = '';
    for (const char of glob) {
        if (char === '*') {
            source += '[^/]*';
        } else if (char === '?') {
            source += '[^/]';
        } else {
            source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
        }
    }
    return new RegExp(`^${source}$`);
}

export interface DevicePattern {
    pattern: string
    exclude: readonly string[]
}

/** The first match, by name, or null when nothing matches. */
export async function resolveDevice (spec: DevicePattern, fs: DeviceFs): Promise<string | null> {
    const excluded = spec.exclude.map(globToRegExp);
    const isExcluded = (path: string) => excluded.some(re => re.test(path) || re.test(basename(path)));

    if (!GLOB_CHARS.test(spec.pattern)) {
        return !isExcluded(spec.pattern) && await fs.exists(spec.pattern) ? spec.pattern : null;
    }

    const directory = dirname(spec.pattern);
    if (GLOB_CHARS.test(directory)) {
        throw new Error(`--device: only the last path segment may hold a wildcard, got '${spec.pattern}'`);
    }

    const matcher = globToRegExp(basename(spec.pattern));
    const names = await fs.readdir(directory).catch(() => [] as string[]);
    const match = names
        .filter(name => matcher.test(name))
        .map(name => join(directory, name))
        .filter(path => !isExcluded(path))
        .sort()[0];
    return match ?? null;
}
