/**
 * The firmware catalog routes the UI calls, answered from GitHub the way the
 * hosted site's Nitro server answers them when it has no object store
 * (`server/api/files.ts`, `server/utils/github-files.ts`,
 * `server/api/github-asset.get.ts`), so the UI cannot tell the two apart.
 *
 * A companion computer is often offline in the field. Every upstream call has a
 * timeout, so the UI gets a quick error and still configures ESCs; only the
 * release list and downloads need the network.
 */

export interface CatalogFetch {
    (url: string, init: { headers: Record<string, string>, signal: AbortSignal }): Promise<Response>
}

export interface CatalogOptions {
    owner: string
    repo: string
    token: string | null
    fetch: CatalogFetch
    now: () => number
}

interface FolderFile {
    name: string
    url: string
    downloadUrl: string
}

interface Folder {
    name: string
    children: Folder[]
    files: FolderFile[]
}

const LIST_TIMEOUT_MS = 10_000;
const ASSET_TIMEOUT_MS = 60_000;
const CACHE_TTL_MS = 10 * 60 * 1000;

/** The asset proxy follows GitHub's redirects to these hosts and no others. */
const ASSET_HOSTS = new Set([
    'github.com',
    'objects.githubusercontent.com',
    'release-assets.githubusercontent.com',
    'github-releases.githubusercontent.com'
]);

export class CatalogError extends Error {
    readonly status: number;

    constructor (status: number, message: string) {
        super(message);
        this.name = 'CatalogError';
        this.status = status;
    }
}

export class Catalog {
    private readonly options: CatalogOptions;
    private readonly cache = new Map<string, { expires: number, body: unknown }>();

    constructor (options: CatalogOptions) {
        this.options = options;
    }

    /** `GET api/files?filter=releases[&prereleases]`. */
    async files (includePrereleases: boolean): Promise<{ data: Folder[] }> {
        const key = includePrereleases ? 'pre' : 'stable';
        const cached = this.cache.get(key);
        if (cached && cached.expires > this.options.now()) {
            return cached.body as { data: Folder[] };
        }

        const { owner, repo } = this.options;
        const response = await this.get(
            `https://api.github.com/repos/${owner}/${repo}/releases?per_page=100`,
            { accept: 'application/vnd.github+json' },
            LIST_TIMEOUT_MS
        );
        if (!response.ok) {
            throw new CatalogError(502, `GitHub answered ${response.status} listing ${owner}/${repo} releases`);
        }

        const releases = await response.json() as {
            tag_name?: unknown, prerelease?: unknown, assets?: { name?: unknown, browser_download_url?: unknown }[]
        }[];
        const children: Folder[] = [];
        for (const release of Array.isArray(releases) ? releases : []) {
            if (typeof release.tag_name !== 'string') {
                continue;
            }
            const prerelease = release.prerelease === true;
            if (prerelease && !includePrereleases) {
                continue;
            }
            const files = (release.assets ?? [])
                .filter(asset => typeof asset.name === 'string' && typeof asset.browser_download_url === 'string')
                .map((asset) => {
                    const url = `/api/github-asset?url=${encodeURIComponent(asset.browser_download_url as string)}`;
                    return { name: asset.name as string, url, downloadUrl: url };
                });
            if (files.length === 0) {
                continue;
            }
            const name = prerelease && !release.tag_name.endsWith('-rc') ? `${release.tag_name}-rc` : release.tag_name;
            children.push({ name, children: [], files });
        }

        const body = { data: [{ name: 'releases', children, files: [] }] };
        this.cache.set(key, { expires: this.options.now() + CACHE_TTL_MS, body });
        return body;
    }

    /** `GET api/github-asset?url=...`: the asset's bytes and content type. */
    async asset (raw: string | null): Promise<{ body: Uint8Array, contentType: string }> {
        let target: URL;
        try {
            target = new URL(raw ?? '');
        } catch {
            throw new CatalogError(400, 'url query parameter required');
        }
        if (target.protocol !== 'https:' || !ASSET_HOSTS.has(target.hostname)) {
            throw new CatalogError(400, 'url host not allowed');
        }

        const response = await this.get(target.toString(), { accept: 'application/octet-stream' }, ASSET_TIMEOUT_MS);
        if (!response.ok) {
            throw new CatalogError(response.status === 404 ? 404 : 502, `upstream failed: ${response.status}`);
        }
        return {
            body: new Uint8Array(await response.arrayBuffer()),
            contentType: response.headers.get('content-type') ?? 'application/octet-stream'
        };
    }

    private async get (url: string, headers: Record<string, string>, timeoutMs: number): Promise<Response> {
        const all: Record<string, string> = { 'user-agent': 'ark32-cli-serve', ...headers };
        if (this.options.token) {
            all.authorization = `Bearer ${this.options.token}`;
        }
        try {
            return await this.options.fetch(url, { headers: all, signal: AbortSignal.timeout(timeoutMs) });
        } catch (error) {
            const offline = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
            throw new CatalogError(504, offline
                ? `${new URL(url).hostname} did not answer within ${timeoutMs / 1000} s; is this device online?`
                : `cannot reach ${new URL(url).hostname}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}
