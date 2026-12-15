/**
 * Stage a package and its runtime dependencies out of the repo's node_modules, for
 * archives that run the CLI outside this repo: the per-target standalone binaries
 * (`build-cli-binary.mjs`) and the device archive ARK-OS installs
 * (`build-device-archive.mjs`).
 */
import { cpSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Copy `serialport` and its transitive dependencies out of the repo's own
 * `node_modules`.
 *
 * Resolved from the hoisted root rather than by `require.resolve`, because a
 * nested copy would be missed and a hoisted one found twice. Optional and peer
 * dependencies are skipped: `serialport`'s tree has none that matter at runtime,
 * and following them would drag in build tooling.
 */
export function stageRuntime (repo, rootPackage, destination) {
    const seen = new Set();
    const queue = [rootPackage];

    while (queue.length > 0) {
        const name = queue.shift();
        if (seen.has(name)) {
            continue;
        }
        seen.add(name);

        const from = join(repo, 'node_modules', name);
        const manifestPath = join(from, 'package.json');
        if (!existsSync(manifestPath)) {
            throw new Error(
                `${name} is not in node_modules. Run 'yarn install' before building the binary.`
            );
        }

        cpSync(from, join(destination, name), { recursive: true, dereference: true });

        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        for (const dependency of Object.keys(manifest.dependencies ?? {})) {
            queue.push(dependency);
        }
    }

    return [...seen].sort();
}

