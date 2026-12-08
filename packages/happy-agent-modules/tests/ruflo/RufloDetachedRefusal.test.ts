/**
 * Regression test from the independent review of 7090ba433 (Fable 5.2), E10: on a runtime that
 * does not honour `detached`, the server is refused at start because it does not lead its own
 * process group, and it must not stay running (R3). Every stop relies on that group.
 */
import { afterEach, expect, it, vi } from "vitest";

import { rufloLoopOperationId } from "../../sources/ruflo/index.js";
import { listRufloProcesses } from "../../sources/ruflo/persistence/rufloProcessRows.js";
import { readRufloProcessTable } from "../../sources/ruflo/impl/rufloProcessTable.js";
import { REAL_RUFLO_HOME, rufloFixture, type RufloFixture } from "./rufloFixture.js";

vi.mock("../../sources/utils/hiddenChildProcess.js", async (load) => {
    const actual = await load<typeof import("../../sources/utils/hiddenChildProcess.js")>();
    return {
        ...actual,
        spawnHidden: ((file: string, args: string[], options: object) =>
            actual.spawnHidden(file, args, { ...options, detached: false })) as never,
    };
});
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const AGENT = "agentone000000000000000001";
const ON = '[feature.ruflo]\nenabled = true\nmax_agents = 2\nprojects = ["/repo/one"]\n';
const fixtures: RufloFixture[] = [];
const mine: number[] = [];
afterEach(async () => {
    for (const fixture of fixtures.splice(0)) await fixture.close();
    for (const pid of mine.splice(0)) {
        try {
            process.kill(pid, "SIGKILL");
        } catch {
            // gone
        }
    }
});

(REAL_RUFLO_HOME === undefined ? it.skip : it)(
    "E10: a server that does not lead its own group is refused and does not stay running",
    async () => {
        const f = await rufloFixture({ runtime: "real", toml: ON });
        fixtures.push(f);
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        const operation = await f.ruflo.beginOperation(
            f.ctx,
            AGENT,
            rufloLoopOperationId(AGENT, "x"),
        );
        await new Promise((resolve) => setTimeout(resolve, 500));
        const left = (await readRufloProcessTable()).filter(
            (row) => !row.zombie && row.command.includes(`${f.rufloHome}/`),
        );
        for (const row of left) mine.push(row.pid);
        console.log(
            `E10 operation=${JSON.stringify(operation)} left=${JSON.stringify(left.map((r) => ({ pid: r.pid, ppid: r.ppid, pgid: r.pgid })))} self=${String(process.pid)} records=${JSON.stringify(await listRufloProcesses(f.ctx))} status=${JSON.stringify(await f.ruflo.status(f.ctx))}`,
        );
        await f.ruflo.setEnabled(f.ctx, false);
        const after = (await readRufloProcessTable()).filter(
            (row) => !row.zombie && row.command.includes(`${f.rufloHome}/`),
        );
        console.log(`E10 after setEnabled(false): left=${JSON.stringify(after.map((r) => r.pid))}`);
        expect(left.map((row) => row.pid)).toEqual([]);
    },
);
