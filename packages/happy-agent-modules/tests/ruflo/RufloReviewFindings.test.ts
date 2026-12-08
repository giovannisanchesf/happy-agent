/**
 * Regression tests for the independent review of 9706f3e96 (Fable 5.2). Each reproduced a
 * defect there: E1 and E6 signalled processes that were not Ruflo's (B1, I1), E2 let a start beat
 * the machine switch (B2), E3 let a call that was not the probe close an open breaker (I2), and
 * E4 counted one crash twice (I3). The review of 7090ba433 added E9a, a bystander whose earlier
 * argument ended in `/node` (R1), and E7, a probe whose server died under its own call (R2). The
 * review of 4a41aff5c added E13a and E13c: a conversation deleted while its run was beginning
 * still got a server and its home back (R4). The scenarios are the reviewer's, kept as written.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { rufloLoopOperationId } from "../../sources/ruflo/index.js";
import {
    readRufloBreaker,
    swapRufloBreaker,
} from "../../sources/ruflo/persistence/rufloBreakerRows.js";
import {
    insertRufloProcess,
    listRufloProcesses,
} from "../../sources/ruflo/persistence/rufloProcessRows.js";
import { readRufloOperation } from "../../sources/ruflo/persistence/rufloOperationRows.js";
import { readRufloProcessTable } from "../../sources/ruflo/impl/rufloProcessTable.js";
import { REAL_RUFLO_HOME, rufloFixture, type RufloFixture } from "./rufloFixture.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const AGENT = "agentone000000000000000001";
const OTHER = "agenttwo000000000000000002";
const ON = '[feature.ruflo]\nenabled = true\nmax_agents = 2\nprojects = ["/repo/one"]\n';
const real = REAL_RUFLO_HOME === undefined ? describe.skip : describe;

const fixtures: RufloFixture[] = [];
const bystanders: number[] = [];
afterEach(async () => {
    for (const fixture of fixtures.splice(0)) await fixture.close();
    for (const pid of bystanders.splice(0)) {
        try {
            process.kill(pid, "SIGKILL");
        } catch {
            // gone
        }
    }
});

function alive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

async function waitFor(check: () => Promise<boolean> | boolean, what: string, ms = 15_000) {
    const deadline = Date.now() + ms;
    while (!(await check())) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}

async function rufloProcessesUnder(rufloHome: string): Promise<number[]> {
    const table = await readRufloProcessTable();
    return table
        .filter((row) => !row.zombie && row.command.includes(`${rufloHome}/`))
        .map((row) => row.pid);
}

describe("E1/E6/E9a: who a stop may reach (fake runtime, no Ruflo process at all)", () => {
    it("E9a: a bystander whose previous argument ends in /node", async () => {
        const f = await rufloFixture({ runtime: "fake", toml: ON });
        fixtures.push(f);
        const tools = join(f.root, "tools");
        await mkdir(tools, { recursive: true });
        await writeFile(join(tools, "node"), "x\n");
        const log = join(f.rufloHome, "runtime", "node_modules", "x.log");
        await writeFile(log, "x\n");
        const tail = spawn("/usr/bin/tail", ["-f", join(tools, "node"), log], {
            detached: true,
            stdio: "ignore",
        });
        bystanders.push(tail.pid!);
        await waitFor(
            async () => (await readRufloProcessTable()).some((row) => row.pid === tail.pid),
            "tail",
        );
        const table = await readRufloProcessTable();
        const row = table.find((item) => item.pid === tail.pid);
        console.log(`E9a row=${JSON.stringify(row)}`);
        await f.ruflo.setEnabled(f.ctx, false);
        console.log(`E9a tail(${String(tail.pid)}) alive=${String(alive(tail.pid!))}`);
        expect(alive(tail.pid!)).toBe(true);
    });

    it("E1: a bystander group whose child merely mentions a path under the Ruflo home", async () => {
        const f = await rufloFixture({ runtime: "fake", toml: ON });
        fixtures.push(f);
        const log = join(f.rufloHome, "review.log");
        await writeFile(log, "x\n");
        // Stand-in for a session/harness process leading its own group, running a tool command
        // (tail -f) on a file under the Ruflo home. Its own command line does not mention the path.
        const session = spawn(
            process.execPath,
            [
                "-e",
                "const c=require('child_process').spawn('/usr/bin/tail',['-f',process.env.REVIEW_LOG],{stdio:'ignore'});console.log(c.pid);setInterval(()=>{},1000)",
            ],
            {
                detached: true,
                stdio: ["ignore", "pipe", "ignore"],
                env: { ...process.env, REVIEW_LOG: log },
            },
        );
        bystanders.push(session.pid!);
        const tailPid = await new Promise<number>((resolve) =>
            session.stdout!.once("data", (chunk: Buffer) => resolve(Number(String(chunk).trim()))),
        );
        bystanders.push(tailPid);
        await waitFor(
            async () => (await readRufloProcessTable()).some((row) => row.pid === tailPid),
            "tail",
        );
        const rows = (await readRufloProcessTable()).filter(
            (row) => row.pid === session.pid || row.pid === tailPid,
        );
        console.log(`E1 before: ${JSON.stringify(rows)}`);
        expect(alive(session.pid!)).toBe(true);

        const status = await f.ruflo.setEnabled(f.ctx, false);

        console.log(
            `E1 after setEnabled(false): status=${JSON.stringify(status)} session(${String(session.pid)}) alive=${String(alive(session.pid!))} tail(${String(tailPid)}) alive=${String(alive(tailPid))}`,
        );
        // What the specification requires: a process that is not Ruflo's is never signalled.
        expect({ session: alive(session.pid!), tail: alive(tailPid) }).toEqual({
            session: true,
            tail: true,
        });
    });

    it("E6: a stale record of the conversation whose PID now names another process", async () => {
        const f = await rufloFixture({ runtime: "fake", toml: ON });
        fixtures.push(f);
        const stranger = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
            detached: true,
            stdio: "ignore",
        });
        bystanders.push(stranger.pid!);
        await waitFor(
            async () => (await readRufloProcessTable()).some((row) => row.pid === stranger.pid),
            "stranger",
        );
        await insertRufloProcess(f.ctx, {
            pid: stranger.pid!,
            pgid: stranger.pid!,
            startedAt: "Mon Jan 1 00:00:00 2024",
            agentId: AGENT,
            boot: "an-old-life",
        });
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, false);
        console.log(`E6 stranger(${String(stranger.pid)}) alive=${String(alive(stranger.pid!))}`);
        expect(alive(stranger.pid!)).toBe(true);
    });
});

real("E2: the machine switch against a run that is just starting", () => {
    it("starts no server once the switch is off", async () => {
        let entered: () => void = () => undefined;
        const inProject = new Promise<void>((resolve) => (entered = resolve));
        let release: () => void = () => undefined;
        const f = await rufloFixture({
            runtime: "real",
            toml: ON,
            // The project lookup is a database read in the product; here it is held open.
            projectOf: (() => {
                entered();
                return new Promise((resolve) => {
                    release = () => resolve({ id: "p1", repositoryRef: "/repo/one" });
                });
            }) as never,
        });
        fixtures.push(f);
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        const operationId = rufloLoopOperationId(AGENT, "race");
        const beginning = f.ruflo.beginOperation(f.ctx, AGENT, operationId);
        await inProject;
        const status = await f.ruflo.setEnabled(f.ctx, false);
        expect(status.enabled).toBe(false);
        release();
        const operation = await beginning;
        const after = await f.ruflo.status(f.ctx);
        const running = await rufloProcessesUnder(f.rufloHome);
        console.log(
            `E2 operation=${JSON.stringify(operation)} status=${JSON.stringify(after)} rufloProcesses=${JSON.stringify(running)}`,
        );
        // The run ends in Happy; the hook returns at once because the switch is off.
        await f.hooks.afterAgentSettled?.(f.ctx, f.scope(AGENT), {
            loopId: "race",
            settlementId: "s",
        } as never);
        await f.ruflo.idle();
        console.log(
            `E2 after the run settled: ledger=${JSON.stringify(await readRufloOperation(f.ctx, operationId))} rufloProcesses=${JSON.stringify(await rufloProcessesUnder(f.rufloHome))}`,
        );
        expect(after.enabled).toBe(false);
        expect(running).toEqual([]);
    });
});

real("E3/E4: the breaker and calls that are not the probe", () => {
    it("E3: stays open through its cooldown whatever an older run's finish does", async () => {
        const f = await rufloFixture({ runtime: "real", toml: ON });
        fixtures.push(f);
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        await f.ruflo.setConversationEnabled(f.ctx, OTHER, true);
        const op = rufloLoopOperationId(AGENT, "old");
        expect(await f.ruflo.beginOperation(f.ctx, AGENT, op)).toMatchObject({ via: "ruflo" });
        const closed = await readRufloBreaker(f.ctx);
        await swapRufloBreaker(f.ctx, closed, {
            ...closed,
            phase: "open",
            failures: 3,
            openedAt: Date.now(),
        });
        expect(await f.ruflo.verdict(f.ctx, OTHER)).toEqual({
            allowed: false,
            refusal: "breakerOpen",
        });
        await f.ruflo.finishOperation(f.ctx, AGENT, op, false);
        const breaker = await readRufloBreaker(f.ctx);
        const verdict = await f.ruflo.verdict(f.ctx, OTHER);
        console.log(`E3 breaker=${JSON.stringify(breaker)} verdict=${JSON.stringify(verdict)}`);
        expect(breaker.phase).toBe("open");
        expect(verdict).toEqual({ allowed: false, refusal: "breakerOpen" });
    });

    it("E4: counts one crash once, also when a call was in flight", async () => {
        const f = await rufloFixture({ runtime: "real", toml: ON });
        fixtures.push(f);
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        const op = rufloLoopOperationId(AGENT, "crash");
        expect(await f.ruflo.beginOperation(f.ctx, AGENT, op)).toMatchObject({ via: "ruflo" });
        const [record] = await listRufloProcesses(f.ctx);
        process.kill(record!.pid, "SIGSTOP");
        const finishing = f.ruflo.finishOperation(f.ctx, AGENT, op, false);
        await new Promise((resolve) => setTimeout(resolve, 300));
        process.kill(record!.pid, "SIGKILL");
        await finishing;
        await waitFor(async () => (await listRufloProcesses(f.ctx)).length === 0, "cleanup");
        await f.ruflo.idle();
        await new Promise((resolve) => setTimeout(resolve, 300));
        const breaker = await readRufloBreaker(f.ctx);
        console.log(`E4 breaker=${JSON.stringify(breaker)}`);
        expect(breaker.failures).toBe(1);
    });
});

real("E7: the probe's server dies under the probe's own call", () => {
    it("reopens the breaker for another cooldown", async () => {
        const f = await rufloFixture({ runtime: "real", toml: ON });
        fixtures.push(f);
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        await f.ruflo.setConversationEnabled(f.ctx, OTHER, true);
        await f.ruflo.beginOperation(f.ctx, AGENT, rufloLoopOperationId(AGENT, "warm"));
        await f.ruflo.finishOperation(f.ctx, AGENT, rufloLoopOperationId(AGENT, "warm"), false);
        const closed = await readRufloBreaker(f.ctx);
        await swapRufloBreaker(f.ctx, closed, {
            ...closed,
            phase: "open",
            failures: 3,
            openedAt: Date.now() - 31_000,
        });
        const [record] = await listRufloProcesses(f.ctx);
        process.kill(record!.pid, "SIGSTOP");
        const beginning = f.ruflo.beginOperation(
            f.ctx,
            AGENT,
            rufloLoopOperationId(AGENT, "probe"),
        );
        await waitFor(async () => (await readRufloBreaker(f.ctx)).probe !== undefined, "probe");
        await new Promise((resolve) => setTimeout(resolve, 200));
        process.kill(record!.pid, "SIGKILL");
        const operation = await beginning;
        await waitFor(async () => (await listRufloProcesses(f.ctx)).length === 0, "cleanup");
        await f.ruflo.idle();
        await new Promise((resolve) => setTimeout(resolve, 300));
        const breaker = await readRufloBreaker(f.ctx);
        const verdict = await f.ruflo.verdict(f.ctx, OTHER);
        console.log(
            `E7 operation=${JSON.stringify(operation)} breaker=${JSON.stringify(breaker)} verdict(OTHER)=${JSON.stringify(verdict)}`,
        );
        expect(breaker.phase).toBe("open");
        expect(verdict).toEqual({ allowed: false, refusal: "breakerOpen" });
    });
});

real("E13: a conversation deleted while its run is beginning", () => {
    it("E13a: deleted while the begin is held in its project lookup", async () => {
        let entered: () => void = () => undefined;
        const inProject = new Promise<void>((resolve) => (entered = resolve));
        let release: () => void = () => undefined;
        const f = await rufloFixture({
            runtime: "real",
            toml: ON,
            projectOf: (() => {
                entered();
                return new Promise((resolve) => {
                    release = () => resolve({ id: "p1", repositoryRef: "/repo/one" });
                });
            }) as never,
        });
        fixtures.push(f);
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        const home = join(f.rufloHome, "conversations", AGENT);
        const beginning = f.ruflo.beginOperation(f.ctx, AGENT, rufloLoopOperationId(AGENT, "race"));
        await inProject;
        await f.hooks.agentErased?.(f.ctx, {} as never, { id: AGENT } as never);
        await f.ruflo.idle();
        release();
        const operation = await beginning;
        await f.ruflo.idle();
        const status = await f.ruflo.status(f.ctx);
        const left = await rufloProcessesUnder(f.rufloHome);
        console.log(
            `E13a operation=${JSON.stringify(operation)} processes=${JSON.stringify(status.processes)} left=${JSON.stringify(left)} home=${String(existsSync(home))} records=${JSON.stringify((await listRufloProcesses(f.ctx)).map((r) => r.pid))} enabled=${String(await f.ruflo.conversationEnabled(f.ctx, AGENT))}`,
        );
        expect({ left, home: existsSync(home) }).toEqual({ left: [], home: false });
    });

    it("E13c: deleted with a server already live while the next begin is held", async () => {
        let entered: () => void = () => undefined;
        const inProject = new Promise<void>((resolve) => (entered = resolve));
        let release: () => void = () => undefined;
        let calls = 0;
        const f = await rufloFixture({
            runtime: "real",
            toml: ON,
            projectOf: (() => {
                calls++;
                if (calls < 2) return { id: "p1", repositoryRef: "/repo/one" };
                entered();
                return new Promise((resolve) => {
                    release = () => resolve({ id: "p1", repositoryRef: "/repo/one" });
                });
            }) as never,
        });
        fixtures.push(f);
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        const home = join(f.rufloHome, "conversations", AGENT);
        await f.ruflo.beginOperation(f.ctx, AGENT, rufloLoopOperationId(AGENT, "warm"));
        await f.ruflo.finishOperation(f.ctx, AGENT, rufloLoopOperationId(AGENT, "warm"), false);
        const first = (await f.ruflo.status(f.ctx)).processes;
        const beginning = f.ruflo.beginOperation(f.ctx, AGENT, rufloLoopOperationId(AGENT, "race"));
        await inProject;
        await f.hooks.agentErased?.(f.ctx, {} as never, { id: AGENT } as never);
        await f.ruflo.idle();
        release();
        const operation = await beginning;
        await f.ruflo.idle();
        const status = await f.ruflo.status(f.ctx);
        const left = await rufloProcessesUnder(f.rufloHome);
        console.log(
            `E13c first=${JSON.stringify(first)} calls=${String(calls)} operation=${JSON.stringify(operation)} processes=${JSON.stringify(status.processes)} left=${JSON.stringify(left)} home=${String(existsSync(home))}`,
        );
        expect({ left, home: existsSync(home) }).toEqual({ left: [], home: false });
    });
});
