/**
 * The claim on the flight controller's port, which outlives any one client.
 *
 * On a companion computer something else owns the port between sessions (ARK-OS
 * runs mavlink-router on it), so a session starts by running the claim command
 * and ends by running the release command. The claim deliberately does not end
 * when the socket does. A PX4 session begins by setting `SYS_USB_AUTO=1` and
 * rebooting the flight controller, which drops the port and the socket with it;
 * PX4 then picks its USB protocol from the first bytes it hears, once per boot,
 * so a router restarted in that gap would win and the configurator could never
 * connect. A claim is therefore released on an explicit request (the UI's
 * Disconnect), `releaseAfterMs` after its last client left, or when the server
 * stops.
 */

export interface CommandResult {
    ok: boolean
    /** stdout and stderr, trimmed, for the error a client sees. */
    output: string
}

export interface ClaimTimers {
    now(): number
    setTimeout(callback: () => void, ms: number): unknown
    clearTimeout(handle: unknown): void
}

/**
 * A record that the claim is held, kept where the next run can see it. Only a
 * clean release clears it, so a run killed while holding the claim leaves it
 * behind for the next one to act on.
 */
export interface ClaimState {
    set(): Promise<void>
    clear(): Promise<void>
    isSet(): Promise<boolean>
}

export interface ClaimOptions {
    claimCommand: string | null
    releaseCommand: string | null
    releaseAfterMs: number
    runCommand: (command: string) => Promise<CommandResult>
    /** Runs before the release command, still holding the claim. Must not throw. */
    beforeRelease?: () => Promise<void>
    state?: ClaimState | null
    timers: ClaimTimers
    log: (message: string) => void
}

export class ClaimError extends Error {
    constructor (message: string) {
        super(message);
        this.name = 'ClaimError';
    }
}

export class ClaimManager {
    private readonly options: ClaimOptions;
    private claimed = false;
    private timer: unknown = null;
    private releaseAtValue: number | null = null;
    /** Claim and release run one at a time, in the order they were asked for. */
    private chain: Promise<unknown> = Promise.resolve();

    constructor (options: ClaimOptions) {
        this.options = options;
    }

    get isClaimed (): boolean {
        return this.claimed;
    }

    get releaseAt (): number | null {
        return this.releaseAtValue;
    }

    /** Take the port for a client. Throws {@link ClaimError} when the command fails. */
    claim (): Promise<void> {
        this.cancelTimer();
        return this.enqueue(async () => {
            if (this.claimed) {
                return;
            }
            const command = this.options.claimCommand;
            if (command) {
                const result = await this.options.runCommand(command);
                if (!result.ok) {
                    throw new ClaimError(result.output || `'${command}' failed`);
                }
                this.options.log(`claimed the port (${command})`);
            }
            this.claimed = true;
            await this.options.state?.set();
        });
    }

    /** The last client left: release after the grace period unless one returns. */
    scheduleRelease (): void {
        this.cancelTimer();
        if (!this.claimed) {
            return;
        }
        const { timers, releaseAfterMs } = this.options;
        this.releaseAtValue = timers.now() + releaseAfterMs;
        this.timer = timers.setTimeout(() => {
            this.timer = null;
            this.releaseAtValue = null;
            this.release().catch(() => {});
        }, releaseAfterMs);
        this.options.log(`releasing the port in ${Math.round(releaseAfterMs / 1000)} s unless a client returns`);
    }

    /** Give the port back now. Safe to repeat. */
    release (): Promise<void> {
        this.cancelTimer();
        return this.enqueue(async () => {
            if (!this.claimed) {
                return;
            }
            await this.options.beforeRelease?.();
            this.claimed = false;
            const command = this.options.releaseCommand;
            if (command) {
                const result = await this.options.runCommand(command);
                this.options.log(result.ok
                    ? `released the port (${command})`
                    : `release command failed: ${result.output || command}`);
            }
            await this.options.state?.clear();
        });
    }

    private cancelTimer (): void {
        if (this.timer !== null) {
            this.options.timers.clearTimeout(this.timer);
            this.timer = null;
        }
        this.releaseAtValue = null;
    }

    private enqueue<T> (work: () => Promise<T>): Promise<T> {
        const next = this.chain.then(work, work);
        this.chain = next.catch(() => {});
        return next;
    }
}
