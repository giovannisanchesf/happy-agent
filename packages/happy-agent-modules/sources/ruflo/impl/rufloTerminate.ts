import type { RufloStopReport } from "../Ruflo.js";
import type { RufloProcessRow } from "./rufloProcessTable.js";
import { rufloProcessTree, type RufloProcessRoot } from "./rufloProcessTree.js";

/** How often a stop looks again while it waits for processes to leave. */
const POLL_MS = 50;
/** How long a SIGKILL is given to show in the process table. */
const KILL_SETTLE_MS = 2_000;

export interface RufloTerminateOptions {
    /** How long SIGTERM is given before SIGKILL. */
    readonly graceMs: number;
    readonly readTable: () => Promise<readonly RufloProcessRow[]>;
}

/** How many times the tree is listed again while it is being frozen. */
const FREEZE_ROUNDS = 8;

/**
 * Stop the roots and everything they own: every member of each owned process group and every
 * descendant. The tree is frozen first — listed, SIGSTOPped, and listed again until nothing new
 * appears — so a process forked while the stop is under way cannot slip out of it. Then SIGTERM
 * goes to every owned group and to each owned process outside those groups, with SIGCONT so a
 * stopped process can act on it. Once the grace runs out, whatever is left is frozen again, which
 * also catches anything forked during the grace, and SIGKILLed the same way. Survivors are
 * reported rather than missed.
 */
export async function terminateRufloProcesses(
    roots: readonly RufloProcessRoot[],
    options: RufloTerminateOptions,
): Promise<RufloStopReport> {
    if (roots.length === 0) return { signalled: [], killed: [], survivors: [] };
    const before = await freeze(roots, [], options);
    if (before.length === 0) return { signalled: [], killed: [], survivors: [] };
    const groups = ownedGroups(before, roots);
    const loose = before.filter((row) => !groups.has(row.pgid)).map((row) => row.pid);
    signalAll(groups, loose, "SIGTERM");
    signalAll(groups, loose, "SIGCONT");

    const deadline = Date.now() + options.graceMs;
    let remaining = await stillOwned(options, before, groups);
    while (remaining.length > 0 && Date.now() < deadline) {
        await sleep(POLL_MS);
        remaining = await stillOwned(options, before, groups);
    }
    const signalled = new Map(before.map((row) => [row.pid, row]));
    let killed: number[] = [];
    if (remaining.length > 0) {
        const last = await freeze(roots, remaining, options);
        for (const row of last) signalled.set(row.pid, row);
        const lastGroups = ownedGroups(last, roots);
        for (const pgid of groups) lastGroups.add(pgid);
        signalAll(
            lastGroups,
            last.map((row) => row.pid),
            "SIGKILL",
        );
        killed = last.map((row) => row.pid);
        const all = [...signalled.values()];
        const settle = Date.now() + KILL_SETTLE_MS;
        remaining = await stillOwned(options, all, lastGroups);
        while (remaining.length > 0 && Date.now() < settle) {
            await sleep(POLL_MS);
            remaining = await stillOwned(options, all, lastGroups);
        }
    }
    return {
        signalled: [...signalled.keys()],
        killed,
        survivors: remaining.map((row) => row.pid),
    };
}

/**
 * The owned tree with every member stopped: listed and SIGSTOPped until a listing shows nothing
 * that was not already stopped. `known` adds processes already known to be owned.
 */
async function freeze(
    roots: readonly RufloProcessRoot[],
    known: readonly RufloProcessRow[],
    options: RufloTerminateOptions,
): Promise<RufloProcessRow[]> {
    const stopped = new Map<number, RufloProcessRow>();
    let tree: RufloProcessRow[] = [];
    for (let round = 0; round < FREEZE_ROUNDS; round++) {
        const table = await options.readTable();
        const seeds: RufloProcessRoot[] = [
            ...roots,
            // A known process is a root itself; its group is owned only when it leads it.
            ...[...known, ...stopped.values()].map((row) => ({
                pid: row.pid,
                pgid: row.pgid === row.pid ? row.pid : 0,
            })),
        ];
        tree = rufloProcessTree(table, seeds);
        const fresh = tree.filter((row) => stopped.get(row.pid)?.startedAt !== row.startedAt);
        if (fresh.length === 0) break;
        signalAll(
            ownedGroups(fresh, roots),
            fresh.map((row) => row.pid),
            "SIGSTOP",
        );
        for (const row of fresh) stopped.set(row.pid, row);
    }
    return tree;
}

/**
 * The process groups a stop may signal whole: a root's group, or a group an owned process leads.
 * Only groups of rows the tree already owns count, and the tree never holds the daemon's own
 * group, so a bad root cannot turn a group signal against the daemon. A descendant that sits in
 * someone else's group is signalled alone.
 */
function ownedGroups(
    rows: readonly RufloProcessRow[],
    roots: readonly RufloProcessRoot[],
): Set<number> {
    const rootGroups = new Set(roots.map((root) => root.pgid));
    return new Set(
        rows
            .filter((row) => row.pgid > 1 && (row.pgid === row.pid || rootGroups.has(row.pgid)))
            .map((row) => row.pgid),
    );
}

/** What is still alive of the original tree, plus anything that has joined one of its groups. */
async function stillOwned(
    options: RufloTerminateOptions,
    before: readonly RufloProcessRow[],
    groups: ReadonlySet<number>,
): Promise<RufloProcessRow[]> {
    const table = await options.readTable();
    return table.filter(
        (row) =>
            !row.zombie &&
            (groups.has(row.pgid) ||
                before.some((old) => old.pid === row.pid && old.startedAt === row.startedAt)),
    );
}

function signalAll(groups: ReadonlySet<number>, pids: readonly number[], signal: NodeJS.Signals) {
    for (const pgid of groups) {
        try {
            process.kill(-pgid, signal);
        } catch {
            // The whole group is already gone.
        }
    }
    for (const pid of pids) {
        try {
            process.kill(pid, signal);
        } catch {
            // Already gone.
        }
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
