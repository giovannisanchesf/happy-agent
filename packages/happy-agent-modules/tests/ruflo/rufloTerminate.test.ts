import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { readRufloProcessTable } from "../../sources/ruflo/impl/rufloProcessTable.js";
import { terminateRufloProcesses } from "../../sources/ruflo/impl/rufloTerminate.js";

/**
 * A stubborn tree that is not Ruflo: a group leader and its child both ignore SIGTERM, and the
 * child starts a grandchild in a session of its own that ignores it as well. The grandchild's
 * command line says nothing about Ruflo. This is the shape the prototype's stop left running (D4).
 */
const TREE = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
process.on("SIGTERM", () => {});
const role = process.argv[2];
const out = process.argv[3];
if (role === "leader") {
    spawn(process.execPath, [__filename, "child", out], { stdio: "ignore" });
} else if (role === "child") {
    // The pids are written only once the grandchild says it ignores SIGTERM, so the test never
    // races its startup.
    const grandchild = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});console.log('ready');setInterval(()=>{},1000)"], { stdio: ["ignore", "pipe", "ignore"], detached: true });
    grandchild.stdout.once("data", () => {
        fs.writeFileSync(out, JSON.stringify({ child: process.pid, grandchild: grandchild.pid }));
    });
}
setInterval(() => {}, 1000);
`;

function alive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

describe("stopping a Ruflo process tree", () => {
    it("SIGTERMs the group, then SIGKILLs every member and descendant that ignored it", async () => {
        const dir = await mkdtemp(join(tmpdir(), "ruflo-terminate-"));
        const script = join(dir, "tree.cjs");
        const out = join(dir, "pids.json");
        await writeFile(script, TREE);
        const leader = spawn(process.execPath, [script, "leader", out], {
            detached: true,
            stdio: "ignore",
        });
        const leaderPid = leader.pid!;
        let pids: { child: number; grandchild: number } | undefined;
        for (let i = 0; i < 100 && pids === undefined; i++) {
            await new Promise((resolve) => setTimeout(resolve, 50));
            pids = await readFile(out, "utf8").then(
                (text) => JSON.parse(text) as { child: number; grandchild: number },
                () => undefined,
            );
        }
        if (pids === undefined) throw new Error("the tree did not start");
        const all = [leaderPid, pids.child, pids.grandchild];
        expect(all.every(alive)).toBe(true);
        try {
            const report = await terminateRufloProcesses([{ pid: leaderPid, pgid: leaderPid }], {
                graceMs: 300,
                readTable: readRufloProcessTable,
            });
            expect([...report.signalled].sort()).toEqual([...all].sort());
            expect([...report.killed].sort()).toEqual([...all].sort());
            expect(report.survivors).toEqual([]);
            await new Promise((resolve) => setTimeout(resolve, 100));
            const table = await readRufloProcessTable();
            for (const pid of all) {
                expect(table.some((row) => row.pid === pid && !row.zombie)).toBe(false);
            }
        } finally {
            for (const pid of all) {
                try {
                    process.kill(pid, "SIGKILL");
                } catch {
                    // Already gone, as it should be.
                }
            }
        }
    });

    it("leaves nothing behind when the tree keeps forking while it is being stopped", async () => {
        const dir = await mkdtemp(join(tmpdir(), "ruflo-forking-"));
        const marker = `ruflo-forking-${String(process.pid)}-${String(Date.now())}`;
        const script = join(dir, "forker.cjs");
        // Ignores SIGTERM and starts a new session-leading grandchild every 10 ms, up to 60.
        await writeFile(
            script,
            `const { spawn } = require("node:child_process");
process.on("SIGTERM", () => {});
let n = 0;
setInterval(() => {
    if (n++ > 60) return;
    spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)", "${marker}"], { stdio: "ignore", detached: true });
}, 10);`,
        );
        const leader = spawn(process.execPath, [script, marker], {
            detached: true,
            stdio: "ignore",
        });
        const mine = async () =>
            (await readRufloProcessTable()).filter(
                (row) => !row.zombie && row.command.includes(marker),
            );
        try {
            for (let i = 0; i < 100 && (await mine()).length < 5; i++) {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            const report = await terminateRufloProcesses(
                [{ pid: leader.pid!, pgid: leader.pid! }],
                { graceMs: 300, readTable: readRufloProcessTable },
            );
            expect(report.survivors).toEqual([]);
            await new Promise((resolve) => setTimeout(resolve, 300));
            expect((await mine()).map((row) => row.pid)).toEqual([]);
        } finally {
            // The forker first, so it cannot replace what is killed after it, then every child,
            // until none is left even if the test failed or timed out halfway.
            try {
                process.kill(-leader.pid!, "SIGKILL");
            } catch {
                // Already gone.
            }
            for (let i = 0; i < 20; i++) {
                const left = await mine();
                if (left.length === 0) break;
                for (const row of left) {
                    try {
                        process.kill(row.pid, "SIGKILL");
                    } catch {
                        // Already gone.
                    }
                }
            }
        }
    }, 60_000);

    it("never signals anything when no root is given", async () => {
        const report = await terminateRufloProcesses([], {
            graceMs: 10,
            readTable: async () => {
                throw new Error("must not list processes");
            },
        });
        expect(report).toEqual({ signalled: [], killed: [], survivors: [] });
    });
});
