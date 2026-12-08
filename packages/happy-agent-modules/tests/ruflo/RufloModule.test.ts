import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { parseHappyAgentConfigToml } from "../../sources/config/index.js";
import { rufloLoopOperationId } from "../../sources/ruflo/index.js";
import {
    readRufloBreaker,
    swapRufloBreaker,
} from "../../sources/ruflo/persistence/rufloBreakerRows.js";
import {
    insertRufloOperation,
    readRufloOperation,
} from "../../sources/ruflo/persistence/rufloOperationRows.js";
import { rufloFixture, type RufloFixture } from "./rufloFixture.js";

const processTable = vi.hoisted(() => ({ reads: 0 }));
vi.mock("../../sources/ruflo/impl/rufloProcessTable.js", async (load) => {
    const actual = await load<typeof import("../../sources/ruflo/impl/rufloProcessTable.js")>();
    return {
        ...actual,
        readRufloProcessTable: async () => {
            processTable.reads++;
            return await actual.readRufloProcessTable();
        },
    };
});

const AGENT = "agentone000000000000000001";
const OTHER = "agenttwo000000000000000002";
const ON = '[feature.ruflo]\nenabled = true\nprojects = ["/repo/one"]\n';

const fixtures: RufloFixture[] = [];
afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(fixtures.splice(0).map(async (fixture) => await fixture.close()));
});

async function fixture(options: Parameters<typeof rufloFixture>[0] = {}): Promise<RufloFixture> {
    const created = await rufloFixture(options);
    fixtures.push(created);
    return created;
}

describe("Ruflo while off", () => {
    it("costs a session nothing: no database read, no process listing, no process, no file", async () => {
        const f = await fixture({ runtime: "none" });
        await f.hooks.afterStart?.(f.ctx, {} as never);
        await f.ruflo.idle();
        const queriesBefore = f.queries.count;
        const readsBefore = processTable.reads;
        const loops = 20_000;
        const started = performance.now();
        for (let i = 0; i < loops; i++) {
            await f.hooks.beforeAgentLoop?.(f.ctx, f.scope(AGENT), { loopId: `l${String(i)}` });
            await f.hooks.afterAgentSettled?.(f.ctx, f.scope(AGENT), {
                loopId: `l${String(i)}`,
                settlementId: `s${String(i)}`,
            });
        }
        const perLoopMicros = ((performance.now() - started) * 1_000) / loops;
        await f.ruflo.idle();
        console.log(`ruflo-off: ${perLoopMicros.toFixed(3)} µs per run for both hooks`);
        expect(f.queries.count).toBe(queriesBefore);
        expect(processTable.reads).toBe(readsBefore);
        expect(existsSync(f.rufloHome)).toBe(false);
        expect((await f.ruflo.status(f.ctx)).processes).toEqual([]);
        expect(perLoopMicros).toBeLessThan(50);
    });

    it("adds no tool, prompt, or model, effort, speed, or permission behavior to any session", async () => {
        const f = await fixture();
        expect(Object.keys(f.hooks).sort()).toEqual([
            "afterAgentSettled",
            "afterStart",
            "agentArchived",
            "agentErased",
            "beforeAgentLoop",
        ]);
    });
});

describe("Ruflo's decision", () => {
    it("lets the machine switch outrank everything, then the conversation, project, and limits", async () => {
        const off = await fixture({ runtime: "fake" });
        await off.ruflo.setConversationEnabled(off.ctx, AGENT, true);
        expect(await off.ruflo.verdict(off.ctx, AGENT)).toEqual({
            allowed: false,
            refusal: "turnedOff",
        });

        const missing = await fixture({ runtime: "none", toml: ON });
        await missing.ruflo.setConversationEnabled(missing.ctx, AGENT, true);
        expect(await missing.ruflo.verdict(missing.ctx, AGENT)).toEqual({
            allowed: false,
            refusal: "noRuntime",
        });

        const f = await fixture({
            runtime: "fake",
            toml: '[feature.ruflo]\nenabled = true\nmax_operations_per_hour = 2\nprojects = ["/repo/one/"]\n',
            projectOf: (agentId) =>
                agentId === AGENT ? { id: "p1", repositoryRef: "/repo/one" } : undefined,
        });
        expect(await f.ruflo.verdict(f.ctx, AGENT)).toEqual({
            allowed: false,
            refusal: "conversationOff",
        });
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        await f.ruflo.setConversationEnabled(f.ctx, OTHER, true);
        expect(await f.ruflo.verdict(f.ctx, OTHER)).toEqual({
            allowed: false,
            refusal: "projectNotEligible",
        });
        expect(await f.ruflo.verdict(f.ctx, AGENT)).toEqual({ allowed: true, probe: false });

        for (const id of ["op-a", "op-b"]) {
            await insertRufloOperation(f.ctx, {
                operationId: id,
                agentId: AGENT,
                status: "done",
                via: "ruflo",
                createdAt: Date.now(),
                updatedAt: Date.now(),
            });
        }
        expect(await f.ruflo.verdict(f.ctx, AGENT)).toEqual({
            allowed: false,
            refusal: "usageLimit",
        });

        // A refusal by a limit is written down, once, and Happy keeps the run.
        const recorded = await f.ruflo.beginOperation(f.ctx, AGENT, "op-c");
        expect(recorded).toMatchObject({ status: "done", via: "native", refusal: "usageLimit" });
        expect(await f.ruflo.beginOperation(f.ctx, AGENT, "op-c")).toEqual(recorded);
        // A run Ruflo was never meant for leaves no trace at all.
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, false);
        expect(await f.ruflo.beginOperation(f.ctx, AGENT, "op-d")).toBeUndefined();
        expect(await readRufloOperation(f.ctx, "op-d")).toBeUndefined();
    });

    it("answers a question about the half-open breaker without taking its probe (D6)", async () => {
        const f = await fixture({ runtime: "fake", toml: ON });
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        const initial = await readRufloBreaker(f.ctx);
        expect(
            await swapRufloBreaker(f.ctx, initial, {
                ...initial,
                phase: "open",
                failures: 3,
                openedAt: 1,
            }),
        ).toBe(true);
        const before = await readRufloBreaker(f.ctx);
        expect(await f.ruflo.verdict(f.ctx, AGENT)).toEqual({ allowed: true, probe: true });
        expect(await f.ruflo.verdict(f.ctx, AGENT)).toEqual({ allowed: true, probe: true });
        expect(await readRufloBreaker(f.ctx)).toEqual(before);
    });

    it("grants the half-open probe to exactly one of two daemon lives on one database (D2)", async () => {
        const f = await fixture({ runtime: "fake", toml: ON });
        const second = f.restart();
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        await f.ruflo.setConversationEnabled(f.ctx, OTHER, true);
        await second.ruflo.setConversationEnabled(f.ctx, OTHER, true);
        const initial = await readRufloBreaker(f.ctx);
        await swapRufloBreaker(f.ctx, initial, {
            ...initial,
            phase: "open",
            failures: 3,
            openedAt: 1,
        });

        // Both ask at once; the fake runtime fails, so the one probe reopens the breaker.
        const [a, b] = await Promise.all([
            f.ruflo.beginOperation(f.ctx, AGENT, "probe-a"),
            second.ruflo.beginOperation(f.ctx, OTHER, "probe-b"),
        ]);
        const refusals = [a?.refusal, b?.refusal].sort();
        expect(refusals).toEqual(["halfOpenProbeBusy", "rufloFailed"]);
        const breaker = await readRufloBreaker(f.ctx);
        expect(breaker.phase).toBe("open");
        expect(breaker.probe).toBeUndefined();
    });
});

describe("Ruflo's switches", () => {
    it("persists the machine switch and schedules a durable stop when it goes off", async () => {
        const f = await fixture({ runtime: "fake", toml: ON });
        const status = await f.ruflo.setEnabled(f.ctx, false);
        expect(status).toMatchObject({ enabled: false, runtime: "installed", processes: [] });
        expect(f.durable.invocations).toEqual([{ function: "ruflo-converge" }]);
        // runtime.toml sits beside the Ruflo home, in the daemon's own agent directory.
        const runtimeToml = await readFile(join(f.rufloHome, "..", "runtime.toml"), "utf8");
        const values = parseHappyAgentConfigToml(runtimeToml).values;
        expect(values.feature?.ruflo).toEqual({ enabled: false });
        await f.durable.run(f.ctx, "ruflo-converge");
    });

    it("stops Ruflo even when the durable second sweep cannot be scheduled (I6)", async () => {
        const f = await fixture({ runtime: "fake", toml: ON });
        const original = f.durable.invoke.bind(f.durable);
        f.durable.invoke = async () => {
            throw new Error("the durable store is unavailable");
        };
        const before = processTable.reads;
        await expect(f.ruflo.setEnabled(f.ctx, false)).rejects.toThrow("unavailable");
        // The stop still ran: it listed processes to reap what this installation owns.
        expect(processTable.reads).toBeGreaterThan(before);
        f.durable.invoke = original;
    });

    it("forgets old finished runs at startup and keeps running ones (I7)", async () => {
        const f = await fixture({ runtime: "fake", toml: ON });
        const old = Date.now() - 8 * 24 * 60 * 60_000;
        for (const [id, status] of [
            ["old-done", "done"],
            ["old-running", "running"],
        ] as const) {
            await insertRufloOperation(f.ctx, {
                operationId: id,
                agentId: AGENT,
                status,
                via: status === "done" ? "native" : "ruflo",
                createdAt: old,
                updatedAt: old,
            });
        }
        await insertRufloOperation(f.ctx, {
            operationId: "recent-done",
            agentId: AGENT,
            status: "done",
            via: "ruflo",
            createdAt: Date.now(),
            updatedAt: Date.now(),
        });
        const next = f.restart();
        await next.hooks.afterStart?.(f.ctx, {} as never);
        await next.ruflo.idle();
        expect(await readRufloOperation(f.ctx, "old-done")).toBeUndefined();
        // The earlier life's unfinished run is handed to Happy, and so it is kept, now done.
        expect(await readRufloOperation(f.ctx, "old-running")).toMatchObject({
            status: "done",
            via: "native",
        });
        expect(await readRufloOperation(f.ctx, "recent-done")).toBeDefined();
    });

    it("removes a deleted conversation's Ruflo home and switch", async () => {
        const f = await fixture({ runtime: "fake", toml: ON });
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        const home = join(f.rufloHome, "conversations", AGENT);
        await mkdir(join(home, "project", ".claude-flow"), { recursive: true });
        await f.hooks.agentErased?.(f.ctx, {} as never, { id: AGENT, metadata: undefined });
        await f.ruflo.idle();
        expect(existsSync(home)).toBe(false);
        expect(await f.ruflo.conversationEnabled(f.ctx, AGENT)).toBe(false);
        // A conversation Ruflo never knew costs one delete of its switch and touches no file.
        await f.ruflo.setConversationEnabled(f.ctx, OTHER, true);
        await f.hooks.agentErased?.(f.ctx, {} as never, { id: OTHER, metadata: undefined });
        await f.ruflo.idle();
        expect(await f.ruflo.conversationEnabled(f.ctx, OTHER)).toBe(false);
        expect(existsSync(join(f.rufloHome, "conversations", OTHER))).toBe(false);
        // An ID that could escape Ruflo's home is ignored.
        await f.hooks.agentErased?.(f.ctx, {} as never, { id: "../..", metadata: undefined });
        await f.ruflo.idle();
        expect(existsSync(f.rufloHome)).toBe(true);
    });

    it("refuses a conversation ID that could escape Ruflo's home", async () => {
        const f = await fixture({ runtime: "fake", toml: ON });
        await expect(f.ruflo.setConversationEnabled(f.ctx, "../escape", true)).rejects.toThrow(
            "The agent ID is invalid.",
        );
    });

    it("rolls back in one step: switch, runs, rows, runtime, stores, and policy-trust", async () => {
        const f = await fixture({ runtime: "fake", toml: ON });
        await f.ruflo.setConversationEnabled(f.ctx, AGENT, true);
        const trust = join(
            f.rufloHome,
            "conversations",
            AGENT,
            "xdg",
            "config",
            "ruflo",
            "policy-trust",
        );
        const store = join(f.rufloHome, "conversations", AGENT, "project", ".claude-flow");
        await mkdir(trust, { recursive: true });
        await mkdir(store, { recursive: true });
        await writeFile(join(trust, "anchor"), "x");
        await writeFile(join(store, "tasks.json"), "{}");
        await insertRufloOperation(f.ctx, {
            operationId: rufloLoopOperationId(AGENT, "l1"),
            agentId: AGENT,
            status: "running",
            via: "ruflo",
            taskId: "task-1",
            createdAt: 1,
            updatedAt: 1,
        });
        const breaker = await readRufloBreaker(f.ctx);
        await swapRufloBreaker(f.ctx, breaker, { ...breaker, phase: "open", openedAt: 5 });

        const report = await f.ruflo.rollback(f.ctx);

        expect(report.removed).toEqual([trust, f.rufloHome]);
        expect(existsSync(f.rufloHome)).toBe(false);
        expect(f.durable.invocations).toEqual([
            { function: "ruflo-rollback", operationId: "ruflo-rollback" },
        ]);
        const status = await f.ruflo.status(f.ctx);
        expect(status).toMatchObject({ enabled: false, runtime: "missing", breaker: "closed" });
        expect(await f.ruflo.conversationEnabled(f.ctx, AGENT)).toBe(false);
        expect(await readRufloOperation(f.ctx, rufloLoopOperationId(AGENT, "l1"))).toMatchObject({
            status: "done",
            via: "native",
        });
        expect(await f.ruflo.verdict(f.ctx, AGENT)).toEqual({
            allowed: false,
            refusal: "noRuntime",
        });
        // The durable copy finds nothing left to do.
        await f.durable.run(f.ctx, "ruflo-rollback");
        expect(existsSync(f.rufloHome)).toBe(false);
    });
});
