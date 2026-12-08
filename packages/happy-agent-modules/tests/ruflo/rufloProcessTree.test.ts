import { describe, expect, it } from "vitest";

import {
    parseRufloProcessTable,
    type RufloProcessRow,
} from "../../sources/ruflo/impl/rufloProcessTable.js";
import {
    rufloProcessTree,
    rufloRecordedRoots,
    rufloRuntimeRoots,
} from "../../sources/ruflo/impl/rufloProcessTree.js";

const T = "Mon Dec 8 00:44:12 2026";

function row(
    pid: number,
    ppid: number,
    pgid: number,
    command = "x",
    startedAt = T,
): RufloProcessRow {
    return { pid, ppid, pgid, startedAt, zombie: false, command };
}

describe("Ruflo process ownership", () => {
    it("parses ps rows in the C locale, start time included", () => {
        const rows = parseRufloProcessTable(
            [
                "    1     0     1 Ss   Mon Dec  1 09:00:00 2026     /sbin/launchd",
                "  501     1   501 S    Mon Dec  8 00:44:12 2026     node /h/ruflo/runtime/x.js mcp start",
                "  777   501   501 Z    Mon Dec  8 00:44:13 2026     (node)",
            ].join("\n"),
        );
        expect(rows).toEqual([
            {
                pid: 1,
                ppid: 0,
                pgid: 1,
                startedAt: "Mon Dec 1 09:00:00 2026",
                zombie: false,
                command: "/sbin/launchd",
            },
            {
                pid: 501,
                ppid: 1,
                pgid: 501,
                startedAt: T,
                zombie: false,
                command: "node /h/ruflo/runtime/x.js mcp start",
            },
            {
                pid: 777,
                ppid: 501,
                pgid: 501,
                startedAt: "Mon Dec 8 00:44:13 2026",
                zombie: true,
                command: "(node)",
            },
        ]);
    });

    it("trusts a record only while its PID still names the same process or its group lives on", () => {
        const table = [
            row(100, 1, 100),
            row(200, 1, 200, "unrelated", "Tue Dec 9 10:00:00 2026"),
            row(301, 1, 300),
        ];
        const record = (pid: number, startedAt = T) => ({
            pid,
            pgid: pid,
            startedAt,
            agentId: "a1",
            boot: "b1",
        });
        expect(
            rufloRecordedRoots(table, [record(100), record(200), record(300), record(400)]),
        ).toEqual([
            { pid: 100, pgid: 100 },
            // 200 was reused by an unrelated process: not ours. 300's leader is gone but its
            // group still has a member, so the group is still ours. 400 is gone entirely.
            { pid: 300, pgid: 300 },
        ]);
    });

    it("finds every process running this installation's runtime, and only it", () => {
        const H = "/home/a/.happy/agent/ruflo";
        const real = "/opt/homebrew/Cellar/node/26/bin/node";
        const executables = [`${H}/bin/node`, real];
        const table = [
            row(10, 1, 10, `${H}/bin/node ${H}/runtime/node_modules/ruflo/bin/ruflo.js mcp start`),
            // Ruflo relaunches itself on the real executable behind bin/node.
            row(13, 1, 13, `${real} ${H}/runtime/node_modules/ruflo/bin/ruflo.js daemon start`),
            // A runtime process inside someone else's group: itself, never that group.
            row(14, 50, 50, `${H}/bin/node ${H}/runtime/node_modules/ruflo/bin/ruflo.js mcp start`),
            row(11, 1, 11, `${real} /home/a/.happy/agent/ruflo-other/runtime/node_modules/x.js`),
            row(12, 1, 12, `${real} /home/b/.happy/agent/ruflo/runtime/node_modules/x.js`),
            // The person's own processes that merely name paths in Ruflo's home (B1, R1).
            row(20, 19, 19, `tail -f ${H}/conversations/a1/project/.claude-flow/tasks/store.json`),
            row(21, 19, 19, `grep -r x ${real} ${H}/runtime/node_modules/ruflo`),
            row(22, 19, 19, `vim ${H}/runtime/node_modules/ruflo/bin/ruflo.js`),
            row(23, 19, 19, `tail -f /tmp/tools/node ${H}/runtime/node_modules/x.log`),
            row(24, 19, 19, `node ${H}/runtime/node_modules/ruflo/bin/ruflo.js --version`),
            row(25, 19, 19, `/bin/zsh -c ${real} ${H}/runtime/node_modules/ruflo/bin/ruflo.js`),
        ];
        expect(rufloRuntimeRoots(table, H, executables)).toEqual([
            { pid: 10, pgid: 10 },
            { pid: 13, pgid: 13 },
            { pid: 14, pgid: 0 },
        ]);
        expect(rufloRuntimeRoots(table, `${H}/`, executables)).toEqual(
            rufloRuntimeRoots(table, H, executables),
        );
    });

    it("takes whole groups and every descendant, never the daemon, its ancestors, or its group", () => {
        const table = [
            row(1, 0, 1, "launchd"),
            row(50, 1, 50, "terminal"),
            row(60, 50, 60, "daemon"),
            row(70, 60, 70, "ruflo leader"),
            row(71, 70, 70, "ruflo worker"),
            // A grandchild that left the group (setsid) is still a descendant.
            row(72, 71, 72, "escaped grandchild"),
            // A member whose parent died and was reparented to launchd: found by its group.
            row(73, 1, 70, "orphaned member"),
            row(80, 60, 60, "daemon helper in the daemon's group"),
            row(90, 1, 90, "unrelated"),
        ];
        const owned = rufloProcessTree(table, [{ pid: 70, pgid: 70 }], 60).map((r) => r.pid);
        expect(owned.sort((a, b) => a - b)).toEqual([70, 71, 72, 73]);
        // A root claiming the daemon's own group yields nothing of the daemon's.
        expect(rufloProcessTree(table, [{ pid: 80, pgid: 60 }], 60).map((r) => r.pid)).toEqual([]);
        // A root claiming an ancestor never reaches it.
        expect(rufloProcessTree(table, [{ pid: 50, pgid: 50 }], 60).map((r) => r.pid)).toEqual([]);
    });
});
