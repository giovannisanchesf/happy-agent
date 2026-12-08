import { sep } from "node:path";

import type { RufloProcessRecord } from "../Ruflo.js";
import type { RufloProcessRow } from "./rufloProcessTable.js";

/** A process group the supervisor owns, named by its leader. */
export interface RufloProcessRoot {
    readonly pid: number;
    readonly pgid: number;
}

/**
 * The recorded processes that still exist. A record names a group leader by PID and start time.
 * The leader alive with that start time is ours. The leader gone while its group still has
 * members is ours too: a process ID is never reused while a group of that ID exists. A different
 * process at that PID means the group died long ago, so nothing there is ours.
 */
export function rufloRecordedRoots(
    table: readonly RufloProcessRow[],
    records: readonly RufloProcessRecord[],
): RufloProcessRoot[] {
    const roots: RufloProcessRoot[] = [];
    for (const record of records) {
        const leader = table.find((row) => row.pid === record.pid);
        if (leader !== undefined) {
            if (leader.startedAt === record.startedAt && !leader.zombie) {
                roots.push({ pid: record.pid, pgid: record.pgid });
            }
            continue;
        }
        if (table.some((row) => row.pgid === record.pgid && !row.zombie)) {
            roots.push({ pid: record.pid, pgid: record.pgid });
        }
    }
    return roots;
}

/**
 * Processes running this installation's Ruflo runtime, whoever started them: a daemon Ruflo
 * spawned on its own, or a server whose record was lost when Happy Agent died between starting it
 * and writing the record. Only the exact shape of a running runtime counts: the command line
 * starts with one of `executables` (Ruflo's `bin/node` and the real file it links to, which is
 * what Ruflo itself relaunches) followed by a script under `<rufloHome>/runtime/node_modules/`.
 * A process that merely names such paths, such as a `tail`, a `grep`, or an editor of the
 * person's, is never taken. The group is taken only when the process leads it; otherwise the
 * process and its descendants alone.
 */
export function rufloRuntimeRoots(
    table: readonly RufloProcessRow[],
    rufloHome: string,
    executables: readonly string[],
): RufloProcessRoot[] {
    const home = rufloHome.endsWith(sep) ? rufloHome.slice(0, -1) : rufloHome;
    const script = `${home}${sep}runtime${sep}node_modules${sep}`;
    const prefixes = executables.map((executable) => `${executable} ${script}`);
    return table
        .filter((row) => !row.zombie && prefixes.some((prefix) => row.command.startsWith(prefix)))
        .map((row) => ({ pid: row.pid, pgid: row.pgid === row.pid ? row.pgid : 0 }));
}

/**
 * Everything the roots own: each root, every member of each root's process group, and every
 * descendant of any of those, whatever group or command it has. The daemon itself, its
 * ancestors, and its own process group are never included, so no sibling Happy process, no
 * session, and no terminal outside Ruflo can be reached through a root.
 */
export function rufloProcessTree(
    table: readonly RufloProcessRow[],
    roots: readonly RufloProcessRoot[],
    self: number = process.pid,
): RufloProcessRow[] {
    const protectedPids = new Set<number>();
    let cursor: RufloProcessRow | undefined = table.find((row) => row.pid === self);
    const selfGroup = cursor?.pgid;
    protectedPids.add(self);
    while (cursor !== undefined && cursor.ppid > 1 && !protectedPids.has(cursor.ppid)) {
        protectedPids.add(cursor.ppid);
        const parent = cursor.ppid;
        cursor = table.find((row) => row.pid === parent);
    }
    // Nothing protected is ever taken, and nothing is reached through it: the walk below stops
    // at the daemon and its family instead of flooding into them from a bad root.
    const takeable = (row: RufloProcessRow): boolean =>
        !protectedPids.has(row.pid) && row.pgid !== selfGroup && row.pid > 1;
    const groups = new Set(
        roots.map((root) => root.pgid).filter((pgid) => pgid > 1 && pgid !== selfGroup),
    );
    const owned = new Set<number>();
    for (const row of table) {
        if (!takeable(row)) continue;
        if (groups.has(row.pgid) || roots.some((root) => root.pid === row.pid)) owned.add(row.pid);
    }
    let grew = true;
    while (grew) {
        grew = false;
        for (const row of table) {
            if (!owned.has(row.pid) && owned.has(row.ppid) && takeable(row)) {
                owned.add(row.pid);
                grew = true;
            }
        }
    }
    return table.filter(
        (row) =>
            owned.has(row.pid) &&
            !row.zombie &&
            !protectedPids.has(row.pid) &&
            row.pgid !== selfGroup &&
            row.pid > 1,
    );
}
