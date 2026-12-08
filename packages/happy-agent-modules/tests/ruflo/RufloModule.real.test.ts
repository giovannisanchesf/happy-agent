import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { rufloLoopOperationId } from "../../sources/ruflo/index.js";
import {
    readRufloBreaker,
    swapRufloBreaker,
} from "../../sources/ruflo/persistence/rufloBreakerRows.js";
import { listRufloProcesses } from "../../sources/ruflo/persistence/rufloProcessRows.js";
import { readRufloOperation } from "../../sources/ruflo/persistence/rufloOperationRows.js";
import { readRufloProcessTable } from "../../sources/ruflo/impl/rufloProcessTable.js";
import { REAL_RUFLO_HOME, rufloFixture, type RufloFixture } from "./rufloFixture.js";

/**
 * Real Ruflo 3.82.0, installed by `installRufloRuntime` with `npm ci` from the committed lock,
 * run in throwaway homes. Set HAPPY_RUFLO_TEST_RUNTIME_HOME to that installation to run these.
 */
const real = REAL_RUFLO_HOME === undefined ? describe.skip : describe;
// Real servers take about half a second to start, and a stop may wait out its grace period.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const AGENT = "agentone000000000000000001";
const OTHER = "agenttwo000000000000000002";
const ON = '[feature.ruflo]\nenabled = true\nmax_agents = 2\nprojects = ["/repo/one"]\n';

const fixtures: RufloFixture[] = [];
afterEach(async () => {
    vi.useRealTimers();
    for (const fixture of fixtures.splice(0)) {
        await fixture.close();
        // Whatever a test did, nothing of its Ruflo may outlive it; a failing test still cleans up.
        const left = await rufloProcessesUnder(fixture.rufloHome);
        for (const pid of left) {
            try {
                process.kill(pid, "SIGKILL");
            } catch {
                // Already gone.
            }
        }
        expect(left).toEqual([]);
    }
});

async function fixture(toml = ON): Promise<RufloFixture> {
    const created = await rufloFixture({ runtime: "real", toml });
    fixtures.push(created);
    await created.hooks.afterStart?.(created.ctx, {} as never);
    await created.ruflo.idle();
    return created;
}

/** Every live process that is Ruflo's by path, or by group or descent from one that is. */
async function rufloProcessesUnder(rufloHome: string): Promise<number[]> {
    const table = await readRufloProcessTable();
    const roots = table.filter((row) => !row.zombie && row.command.includes(`${rufloHome}/`));
    const groups = new Set(roots.map((row) => row.pgid));
    const owned = new Set(roots.map((row) => row.pid));
    for (const row of table) if (!row.zombie && groups.has(row.pgid)) owned.add(row.pid);
    let grew = true;
    while (grew) {
        grew = false;
        for (const row of table) {
            if (!row.zombie && owned.has(row.ppid) && !owned.has(row.pid)) {
                owned.add(row.pid);
                grew = true;
            }
        }
    }
    return [...owned].sort((a, b) => a - b);
}

function environmentOf(pid: number): string {
    return execFileSync("/bin/ps", ["-wwwE", "-o", "command=", "-p", String(pid)], {
        encoding: "utf8",
    });
}

async function begin(f: RufloFixture, agentId: string, loopId: string) {
    return await f.ruflo.beginOperation(f.ctx, agentId, rufloLoopOperationId(agentId, loopId));
}

async function finish(f: RufloFixture, agentId: string, loopId: string, failed = false) {
    return await f.ruflo.finishOperation(
        f.ctx,
        agentId,
        rufloLoopOperationId(agentId, loopId),
        failed,
    );
}

/** Ruflo's own record of a conversation's tasks, read from its store on disk. */
async function storedTasks(
    f: RufloFixture,
    agentId: string,
): Promise<Record<string, { status: string; description: string }>> {
    const store = join(storeOf(f, agentId), "tasks", "store.json");
    return (
        JSON.parse(await readFile(store, "utf8")) as {
            tasks: Record<string, { status: string; description: string }>;
        }
    ).tasks;
}

function storeOf(f: RufloFixture, agentId: string): string {
    return join(f.rufloHome, "conversations", agentId, "project", ".claude-flow");
}

real("Ruflo with real processes", () => {
    it("records a run in Ruflo from an isolated, provider-free server it owns by process group", async () => {
        vi.stubEnv("ANTHROPIC_API_KEY", "sk-must-never-reach-ruflo");
        vi.stubEnv("OPENAI_API_KEY", "sk-must-never-reach-ruflo");
        const f = await fixture();
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);

        const started = await begin(f, AGENT, "l1");
        expect(started).toMatchObject({ status: "running", via: "ruflo" });
        expect(started?.taskId).toMatch(/^task-/);

        const [record] = await listRufloProcesses(f.ctx);
        expect(record).toMatchObject({ agentId: AGENT, pgid: record!.pid });
        const row = (await readRufloProcessTable()).find((item) => item.pid === record!.pid);
        expect(row).toMatchObject({ pgid: record!.pid, ppid: process.pid });
        expect(row!.command).toContain(
            `${f.rufloHome}/runtime/node_modules/ruflo/bin/ruflo.js mcp start`,
        );

        if (process.platform === "darwin") {
            const env = environmentOf(record!.pid);
            expect(env).toContain("RUFLO_DAEMON_AUTOSTART=0");
            expect(env).toContain(`HOME=${join(f.rufloHome, "conversations", AGENT, "home")}`);
            expect(env).toContain(`PATH=${join(f.rufloHome, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`);
            expect(env).not.toContain("sk-must-never-reach-ruflo");
            expect(env).not.toMatch(/ANTHROPIC|OPENAI|CLAUDE_CODE|CODEX_/);
        }

        const tasks = await storedTasks(f, AGENT);
        expect(tasks[started!.taskId!]).toMatchObject({ status: "pending" });

        const finished = await finish(f, AGENT, "l1");
        expect(finished).toMatchObject({ status: "done", via: "ruflo" });
        expect(finished?.taskId).toBeUndefined();
        expect((await storedTasks(f, AGENT))[started!.taskId!]).toMatchObject({
            status: "completed",
        });
        // Nothing of Ruflo's reached the person's real home.
        for (const path of [".claude-flow", ".ruflo", ".swarm", ".config/ruflo"]) {
            expect(existsSync(join(process.env.HOME ?? "/nonexistent", path))).toBe(false);
        }
    });
});

async function waitFor(check: () => Promise<boolean> | boolean, what: string, ms = 15_000) {
    const deadline = Date.now() + ms;
    while (!(await check())) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}

function alive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

real("Ruflo switched off in the middle of work", () => {
    it("stops only Ruflo, keeps its store and a checkpoint, and hands the run to Happy once", async () => {
        const f = await fixture();
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        // A Happy session's process, which must outlive Ruflo being switched off.
        const { spawn } = await import("node:child_process");
        const session = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
            stdio: "ignore",
        });
        try {
            const done = await begin(f, AGENT, "l0");
            await finish(f, AGENT, "l0");
            const running = await begin(f, AGENT, "l1");
            expect(running).toMatchObject({ status: "running", via: "ruflo" });
            const ruflo = await rufloProcessesUnder(f.rufloHome);
            expect(ruflo.length).toBeGreaterThan(0);

            const status = await f.ruflo.setEnabled(f.ctx, false);

            expect(status.processes).toEqual([]);
            expect(await rufloProcessesUnder(f.rufloHome)).toEqual([]);
            expect(alive(session.pid!)).toBe(true);
            expect(alive(process.pid)).toBe(true);
            // The run now belongs to Happy, and Ruflo's store no longer holds it as pending.
            const handed = await readRufloOperation(f.ctx, rufloLoopOperationId(AGENT, "l1"));
            expect(handed).toMatchObject({ status: "done", via: "native" });
            expect(handed?.taskId).toBeUndefined();
            const tasks = await storedTasks(f, AGENT);
            expect(tasks[running!.taskId!]).toMatchObject({ status: "cancelled" });
            const earlier = Object.values(tasks).find(
                (task) => task.description === `happy-op:${done!.operationId}`,
            );
            expect(earlier).toMatchObject({ status: "completed" });
            // Ruflo's checkpoint of the session was written and is kept, with the tasks in it.
            const sessions = await readdir(join(storeOf(f, AGENT), "sessions"));
            expect(sessions.length).toBe(1);
            const checkpoint = await readFile(
                join(storeOf(f, AGENT), "sessions", sessions[0]!),
                "utf8",
            );
            expect(checkpoint).toContain(running!.taskId!);
            // Stopping Ruflo is the supervisor's doing, never a failure (D5).
            expect(await readRufloBreaker(f.ctx)).toMatchObject({ phase: "closed", failures: 0 });

            // The run ends in Happy: nothing is redone, nothing starts.
            expect(await finish(f, AGENT, "l1")).toEqual(handed);
            expect(await begin(f, AGENT, "l2")).toBeUndefined();
            expect(
                await readRufloOperation(f.ctx, rufloLoopOperationId(AGENT, "l2")),
            ).toBeUndefined();
            expect(await rufloProcessesUnder(f.rufloHome)).toEqual([]);

            // Back on, Ruflo resumes in the same store; the handed-off run stays Happy's.
            await f.ruflo.setEnabled(f.ctx, true);
            expect(await begin(f, AGENT, "l3")).toMatchObject({ status: "running", via: "ruflo" });
            const after = await storedTasks(f, AGENT);
            expect(after[running!.taskId!]).toMatchObject({ status: "cancelled" });
            expect(Object.values(after).filter((task) => task.status === "pending")).toHaveLength(
                1,
            );
            expect(await readRufloOperation(f.ctx, rufloLoopOperationId(AGENT, "l1"))).toEqual(
                handed,
            );
        } finally {
            session.kill("SIGKILL");
        }
    });

    it("never counts a stop as a failure and leaves one record, wherever the stop lands", async () => {
        const f = await fixture();
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        const outcomes: string[] = [];
        for (const [index, delay] of [0, 5, 25, 75, 150, 300, 500, 800, 1_200].entries()) {
            await f.ruflo.setEnabled(f.ctx, true);
            const loop = `race-${String(index)}`;
            const beginning = begin(f, AGENT, loop);
            await new Promise((resolve) => setTimeout(resolve, delay));
            const stopping = f.ruflo.setEnabled(f.ctx, false);
            const [operation] = await Promise.all([beginning, stopping]);
            const stored = await readRufloOperation(f.ctx, rufloLoopOperationId(AGENT, loop));
            expect(stored).toEqual(
                operation === undefined
                    ? undefined
                    : expect.objectContaining({ status: "done", via: "native" }),
            );
            expect(stored?.refusal).toBeUndefined();
            expect(await rufloProcessesUnder(f.rufloHome)).toEqual([]);
            expect(await readRufloBreaker(f.ctx)).toMatchObject({ phase: "closed", failures: 0 });
            // Finishing afterwards changes nothing.
            expect(await finish(f, AGENT, loop)).toEqual(stored);
            outcomes.push(
                `${String(delay)}ms:${stored === undefined ? "never-started" : `${stored.via}${operation?.taskId === undefined ? "" : "+task"}`}`,
            );
        }
        console.log(`ruflo-cut-points: ${outcomes.join(" ")}`);
        // Ruflo is left with no pending task of a run Happy owns.
        await f.ruflo.setEnabled(f.ctx, true);
        await begin(f, AGENT, "after");
        const pending = Object.values(await storedTasks(f, AGENT)).filter(
            (task) => task.status === "pending",
        );
        expect(pending.map((task) => task.description)).toEqual([
            `happy-op:${rufloLoopOperationId(AGENT, "after")}`,
        ]);
    });
});

real("Ruflo's circuit breaker with real failures", () => {
    it("counts a server dying under it as a failure and hands its run to Happy (D7)", async () => {
        const f = await fixture();
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        expect(await begin(f, AGENT, "crash")).toMatchObject({ status: "running", via: "ruflo" });
        const [record] = await listRufloProcesses(f.ctx);
        process.kill(record!.pid, "SIGKILL");
        await waitFor(async () => (await readRufloBreaker(f.ctx)).failures === 1, "the failure");
        await waitFor(async () => (await listRufloProcesses(f.ctx)).length === 0, "record cleanup");
        expect((await readRufloBreaker(f.ctx)).lastFailure).toContain("SIGKILL");
        expect(await readRufloOperation(f.ctx, rufloLoopOperationId(AGENT, "crash"))).toMatchObject(
            {
                status: "done",
                via: "native",
            },
        );
        expect(await rufloProcessesUnder(f.rufloHome)).toEqual([]);
        // The next run starts a fresh server, and its success clears the count.
        expect(await begin(f, AGENT, "again")).toMatchObject({ via: "ruflo" });
        expect(await readRufloBreaker(f.ctx)).toMatchObject({ phase: "closed", failures: 0 });
    });

    it("opens on Ruflo's own failures, refuses while open, reopens on a failed probe, closes on a good one", async () => {
        const f = await fixture();
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        await begin(f, AGENT, "first");
        // Ruflo's store is lost while its trust material stays: every command now fails with
        // policy-anchor-log-missing, a failure of Ruflo's own, not of this test's making.
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, false);
        await rm(storeOf(f, AGENT), { recursive: true, force: true });
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        for (const loop of ["f1", "f2", "f3"]) {
            expect(await begin(f, AGENT, loop)).toMatchObject({
                status: "done",
                via: "native",
                refusal: "rufloFailed",
            });
        }
        const open = await readRufloBreaker(f.ctx);
        expect(open).toMatchObject({ phase: "open", failures: 3 });
        expect(open.lastFailure).toContain("policy-anchor-log-missing");

        const servers = (await listRufloProcesses(f.ctx)).map((item) => item.pid);
        expect(await begin(f, AGENT, "while-open")).toMatchObject({
            status: "done",
            via: "native",
            refusal: "breakerOpen",
        });
        expect((await listRufloProcesses(f.ctx)).map((item) => item.pid)).toEqual(servers);

        // Cooldown over, still broken: the one probe fails and the breaker opens again.
        await swapRufloBreaker(f.ctx, open, { ...open, openedAt: Date.now() - 31_000 });
        expect(await begin(f, AGENT, "bad-probe")).toMatchObject({ refusal: "rufloFailed" });
        const reopened = await readRufloBreaker(f.ctx);
        expect(reopened.phase).toBe("open");
        expect(reopened.openedAt).toBeGreaterThan(open.openedAt);

        // The cause is cleared the way rollback clears it; the next probe closes the breaker,
        // and while it is out every other conversation is held back.
        await f.ruflo.setConversationEnabled(f.ctx, OTHER, true);
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, false);
        await rm(
            join(f.rufloHome, "conversations", AGENT, "xdg", "config", "ruflo", "policy-trust"),
            {
                recursive: true,
                force: true,
            },
        );
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        await swapRufloBreaker(f.ctx, reopened, { ...reopened, openedAt: Date.now() - 31_000 });
        const [probe, busy] = await Promise.all([
            begin(f, AGENT, "good-probe"),
            (async () => {
                await waitFor(
                    async () => (await readRufloBreaker(f.ctx)).phase === "half_open",
                    "half-open",
                );
                return await f.ruflo.verdict(f.ctx, OTHER);
            })(),
        ]);
        expect(busy).toEqual({ allowed: false, refusal: "halfOpenProbeBusy" });
        expect(probe).toMatchObject({ status: "running", via: "ruflo" });
        expect(await readRufloBreaker(f.ctx)).toMatchObject({ phase: "closed", failures: 0 });
    });
});

real("Ruflo's probe and a stop", () => {
    it("gives the half-open probe back when a stop, not Ruflo, ends the attempt", async () => {
        const f = await fixture();
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        const closed = await readRufloBreaker(f.ctx);
        await swapRufloBreaker(f.ctx, closed, {
            ...closed,
            phase: "open",
            failures: 3,
            openedAt: Date.now() - 31_000,
        });
        const beginning = begin(f, AGENT, "probe-stopped");
        await waitFor(async () => (await readRufloBreaker(f.ctx)).probe !== undefined, "the probe");
        await f.ruflo.setEnabled(f.ctx, false);
        expect(await beginning).toMatchObject({ status: "done", via: "native" });
        const after = await readRufloBreaker(f.ctx);
        expect(after.probe).toBeUndefined();
        expect(after.phase).toBe("half_open");
        expect(after.failures).toBe(3);
        await f.ruflo.setEnabled(f.ctx, true);
        expect(await f.ruflo.verdict(f.ctx, AGENT)).toEqual({ allowed: true, probe: true });
    });
});

real("a new daemon life", () => {
    it("stops what the last life and Ruflo itself left running, and frees a stranded probe (D1, D3)", async () => {
        const f = await fixture();
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        // Ruflo's store and project marker exist, as after real use.
        await begin(f, AGENT, "warm");
        await f.ruflo.setEnabled(f.ctx, false);
        await f.ruflo.setEnabled(f.ctx, true);

        const { rufloEnvironment } = await import("../../sources/ruflo/impl/rufloEnvironment.js");
        const { rufloConversationPaths, rufloPaths } =
            await import("../../sources/ruflo/impl/rufloPaths.js");
        const { insertRufloProcess } =
            await import("../../sources/ruflo/persistence/rufloProcessRows.js");
        const paths = rufloPaths(f.rufloHome);
        const conversation = rufloConversationPaths(paths, AGENT);
        const env = rufloEnvironment(paths, conversation);
        const { spawn } = await import("node:child_process");
        // The last life's server: recorded, its daemon gone.
        const server = spawn(paths.node, [paths.rufloJs, "mcp", "start"], {
            cwd: conversation.project,
            env,
            detached: true,
            stdio: ["pipe", "ignore", "ignore"],
        });
        // A Ruflo daemon nobody recorded, detached from everything, as Ruflo's autostart leaves one.
        const daemon = spawn(
            paths.node,
            [paths.rufloJs, "daemon", "start", "--foreground", "--quiet"],
            {
                cwd: conversation.project,
                env: { ...env, RUFLO_DAEMON_AUTOSTARTED: "1" },
                detached: true,
                stdio: "ignore",
            },
        );
        daemon.unref();
        await waitFor(
            async () => (await readRufloProcessTable()).some((row) => row.pid === server.pid),
            "server",
        );
        const row = (await readRufloProcessTable()).find((item) => item.pid === server.pid)!;
        await insertRufloProcess(f.ctx, {
            pid: server.pid!,
            pgid: server.pid!,
            startedAt: row.startedAt,
            agentId: AGENT,
            boot: "the-last-life",
        });
        const breaker = await readRufloBreaker(f.ctx);
        await swapRufloBreaker(f.ctx, breaker, {
            ...breaker,
            phase: "half_open",
            probe: { owner: "the-last-life", leaseUntil: Date.now() + 3_600_000 },
        });
        await waitFor(
            async () => (await rufloProcessesUnder(f.rufloHome)).includes(daemon.pid!),
            "daemon",
        );
        expect(await f.ruflo.verdict(f.ctx, AGENT)).toEqual({
            allowed: false,
            refusal: "halfOpenProbeBusy",
        });

        const next = f.restart();
        await next.hooks.afterStart?.(f.ctx, {} as never);
        await next.ruflo.idle();

        expect(alive(server.pid!)).toBe(false);
        expect(alive(daemon.pid!)).toBe(false);
        expect(await rufloProcessesUnder(f.rufloHome)).toEqual([]);
        expect(await listRufloProcesses(f.ctx)).toEqual([]);
        expect((await readRufloBreaker(f.ctx)).probe).toBeUndefined();
        expect(await next.ruflo.verdict(f.ctx, AGENT)).toEqual({ allowed: true, probe: true });
    });

    it("never lets Ruflo autostart a daemon from an initialized project under Happy's environment", async () => {
        const f = await fixture();
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        await begin(f, AGENT, "init");
        const { rufloEnvironment } = await import("../../sources/ruflo/impl/rufloEnvironment.js");
        const { rufloConversationPaths, rufloPaths } =
            await import("../../sources/ruflo/impl/rufloPaths.js");
        const paths = rufloPaths(f.rufloHome);
        const conversation = rufloConversationPaths(paths, AGENT);
        const { execFile } = await import("node:child_process");
        const output = await new Promise<string>((resolve) =>
            execFile(
                paths.node,
                [paths.rufloJs, "task", "list"],
                {
                    cwd: conversation.project,
                    env: rufloEnvironment(paths, conversation),
                    timeout: 60_000,
                },
                (_error, stdout, stderr) => resolve(`${stdout}${stderr}`),
            ),
        );
        expect(output.length).toBeGreaterThan(0);
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        const table = await readRufloProcessTable();
        expect(
            table.filter(
                (row) => row.command.includes(f.rufloHome) && row.command.includes(" daemon"),
            ),
        ).toEqual([]);
        expect(existsSync(join(storeOf(f, AGENT), "daemon.pid"))).toBe(false);
    });
});

real("Ruflo's limits and boundaries", () => {
    it("runs no more servers than allowed and keeps the extra conversation in Happy", async () => {
        const f = await fixture(
            '[feature.ruflo]\nenabled = true\nmax_agents = 1\nprojects = ["p1"]\n',
        );
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        await f.ruflo.setConversationEnabled(f.ctx, OTHER, true);
        expect(await begin(f, AGENT, "a")).toMatchObject({ via: "ruflo" });
        expect(await begin(f, OTHER, "b")).toMatchObject({
            status: "done",
            via: "native",
            refusal: "agentLimit",
        });
        expect((await listRufloProcesses(f.ctx)).map((record) => record.agentId)).toEqual([AGENT]);
        // Turning one conversation off stops only its server.
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, false);
        expect(await rufloProcessesUnder(f.rufloHome)).toEqual([]);
        expect(await begin(f, OTHER, "c")).toMatchObject({ via: "ruflo" });
    });

    it("holds the server limit when conversations start at the same moment", async () => {
        const f = await fixture(
            '[feature.ruflo]\nenabled = true\nmax_agents = 1\nprojects = ["p1"]\n',
        );
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        await f.ruflo.setConversationEnabled(f.ctx, OTHER, true);
        const [a, b] = await Promise.all([
            begin(f, AGENT, "together"),
            begin(f, OTHER, "together"),
        ]);
        expect([a?.via, b?.via].sort()).toEqual(["native", "ruflo"]);
        expect([a?.refusal, b?.refusal]).toContain("agentLimit");
        expect(await listRufloProcesses(f.ctx)).toHaveLength(1);
        expect(await readRufloBreaker(f.ctx)).toMatchObject({ phase: "closed", failures: 0 });
    });

    it("keeps only the newest checkpoints of a conversation (I7)", async () => {
        const f = await fixture();
        for (let i = 0; i < 7; i++) {
            await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
            await begin(f, AGENT, `cycle-${String(i)}`);
            await f.ruflo.setConversationEnabled(f.ctx, AGENT, false);
        }
        const sessions = (await readdir(join(storeOf(f, AGENT), "sessions"))).filter((name) =>
            name.startsWith("session-"),
        );
        expect(sessions).toHaveLength(5);
        // The newest survive: the last checkpoint holds the last run's task.
        const newest = sessions.sort().at(-1)!;
        expect(await readFile(join(storeOf(f, AGENT), "sessions", newest), "utf8")).toContain(
            "happy-",
        );
    });

    it("refuses every tool that could reach a model, a shell, or the network", async () => {
        const { RufloMcpConnection } =
            await import("../../sources/ruflo/impl/RufloMcpConnection.js");
        const { rufloConversationPaths, rufloPaths } =
            await import("../../sources/ruflo/impl/rufloPaths.js");
        const f = await fixture();
        const paths = rufloPaths(f.rufloHome);
        const connection = await RufloMcpConnection.spawn(
            paths,
            rufloConversationPaths(paths, AGENT),
        );
        try {
            await connection.initialize(30_000);
            for (const tool of [
                "managed_agent_create",
                "managed_agent_prompt",
                "agent_execute",
                "terminal_execute",
                "http_fetch",
                "providers_list",
            ]) {
                await expect(connection.call(tool as never, {}, 5_000)).rejects.toThrow(
                    `Happy Agent never calls the Ruflo tool "${tool}".`,
                );
            }
            await expect(connection.call("task_list", {}, 10_000)).resolves.toMatchObject({
                total: 0,
            });
        } finally {
            connection.requestStop();
            process.kill(-connection.pid, "SIGTERM");
            await connection.exited;
        }
    });

    it("rolls back with real Ruflo: nothing running, no store, no policy-trust, runtime gone", async () => {
        const f = await fixture();
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        await begin(f, AGENT, "used");
        const trust = join(
            f.rufloHome,
            "conversations",
            AGENT,
            "xdg",
            "config",
            "ruflo",
            "policy-trust",
        );
        const trustExisted = existsSync(trust);

        const report = await f.ruflo.rollback(f.ctx);

        expect(report.survivors).toEqual([]);
        expect(report.signalled.length).toBeGreaterThan(0);
        expect(await rufloProcessesUnder(f.rufloHome)).toEqual([]);
        expect(existsSync(f.rufloHome)).toBe(false);
        expect(existsSync(trust)).toBe(false);
        expect(report.removed).toContain(f.rufloHome);
        if (trustExisted) expect(report.removed).toContain(trust);
        console.log(
            `ruflo-rollback: policy-trust existed=${String(trustExisted)} removed=${report.removed.join(" ")}`,
        );
        expect(await f.ruflo.status(f.ctx)).toMatchObject({
            enabled: false,
            runtime: "missing",
            processes: [],
        });
        expect(await begin(f, AGENT, "after")).toBeUndefined();
        // The shared installation the test linked to is untouched.
        expect(
            existsSync(
                join(REAL_RUFLO_HOME!, "runtime", "node_modules", "ruflo", "bin", "ruflo.js"),
            ),
        ).toBe(true);
    });
});
