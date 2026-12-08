import { existsSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { createId } from "@paralleldrive/cuid2";
import { Type } from "@sinclair/typebox";
import {
    agentDatabase,
    withAgentDatabase,
    type AgentModule,
    type AgentModuleHooks,
} from "@slopus/happy-agent-base";
import {
    asyncLock,
    detach,
    mapAsyncLock,
    withLifetime,
    type AsyncLock,
    type Context,
    type MapAsyncLock,
} from "@steve.kite/stdlib";

import { ConfigModule } from "../config/index.js";
import { DurableFunctionsModule } from "../durableFunctions/index.js";
import { ProjectsModule } from "../projects/index.js";
import {
    RUFLO_VERSION,
    type RufloBreakerState,
    type RufloOperation,
    type RufloRefusal,
    type RufloRollbackReport,
    type RufloStatus,
    type RufloStopReport,
    type RufloVerdict,
} from "./Ruflo.js";
import { rufloMigrations } from "./RufloMigrations.js";
import {
    rufloBreakerDecide,
    rufloBreakerFailed,
    rufloBreakerReleaseForeign,
    rufloBreakerSucceeded,
    type RufloBreakerOptions,
} from "./impl/rufloBreaker.js";
import {
    installRufloRuntime,
    resolveRufloToolchain,
    type RufloToolchain,
} from "./impl/rufloInstall.js";
import { RufloMcpConnection } from "./impl/RufloMcpConnection.js";
import { rufloConversationPaths, rufloPaths, type RufloPaths } from "./impl/rufloPaths.js";
import { readRufloProcessTable, type RufloProcessRow } from "./impl/rufloProcessTable.js";
import {
    rufloRecordedRoots,
    rufloRuntimeRoots,
    type RufloProcessRoot,
} from "./impl/rufloProcessTree.js";
import { terminateRufloProcesses } from "./impl/rufloTerminate.js";
import {
    deleteRufloBreaker,
    readRufloBreaker,
    swapRufloBreaker,
} from "./persistence/rufloBreakerRows.js";
import {
    clearRufloConversations,
    readRufloConversation,
    writeRufloConversation,
} from "./persistence/rufloConversationRows.js";
import {
    attachRufloTask,
    countRufloOperationsSince,
    finishAllRufloOperationsNatively,
    insertRufloOperation,
    listRunningRufloOperations,
    pruneRufloOperations,
    readRufloOperation,
    updateRufloOperation,
} from "./persistence/rufloOperationRows.js";
import {
    deleteRufloProcesses,
    insertRufloProcess,
    listRufloProcesses,
} from "./persistence/rufloProcessRows.js";

const BREAKER: RufloBreakerOptions = { threshold: 3, cooldownMs: 30_000, probeLeaseMs: 60_000 };
const STARTUP_TIMEOUT_MS = 30_000;
const TOOL_TIMEOUT_MS = 10_000;
/** What a stop spends on Ruflo's own bookkeeping before it signals anything. */
const CHECKPOINT_TIMEOUT_MS = 3_000;
const STOP_GRACE_MS = 4_000;
/** A conversation's server that has recorded nothing for this long is stopped. */
const IDLE_STOP_MS = 10 * 60_000;
const HOUR_MS = 60 * 60_000;
/** Finished runs are kept this long: past the hourly limit, they only answer repeats. */
const LEDGER_RETENTION_MS = 7 * 24 * HOUR_MS;
/** Ruflo session checkpoints kept per conversation; older ones are removed. */
const CHECKPOINTS_KEPT = 5;
/** The most of Ruflo's unfinished tasks one reconciliation reads. */
const RECONCILE_LIMIT = 200;

const RUFLO_CONVERGE_FUNCTION = "ruflo-converge";
const RUFLO_ROLLBACK_FUNCTION = "ruflo-rollback";
const RUFLO_LOCK_KEY = "ruflo";
const emptyArguments = Type.Object({}, { additionalProperties: false });

/** Refusals that mean Ruflo was never in play, so nothing about the run is written down. */
const SILENT_REFUSALS: ReadonlySet<RufloRefusal> = new Set([
    "noRuntime",
    "turnedOff",
    "conversationOff",
    "closing",
]);

/** The Ruflo task type Happy Agent creates; reconciliation looks only at tasks of this type. */
const RUFLO_TASK_TYPE = "happy-run";
const RUFLO_TASK_PREFIX = "happy-op:";

interface LiveConversation {
    readonly agentId: string;
    readonly connection: RufloMcpConnection;
    idle: ReturnType<typeof setTimeout> | undefined;
}

/**
 * One server start in progress. A stop cancels it whatever stage it has reached: before the
 * process exists, the start gives up as soon as it does; after, the process is marked as the
 * supervisor's to stop, so its end is never counted as a failure.
 */
interface RufloStart {
    connection: RufloMcpConnection | undefined;
    cancelled: boolean;
}

function cancelStart(start: RufloStart | undefined): void {
    if (start === undefined) return;
    start.cancelled = true;
    start.connection?.requestStop();
}

/** The server limit was reached between the decision and the start; Ruflo did not fail. */
class RufloAgentLimitError extends Error {}

/** The supervisor stopped a server while it was starting; that is never a Ruflo failure. */
class RufloStoppedError extends Error {}

/**
 * Optional Ruflo coordination, off unless the person at this machine turns it on and then turns
 * it on for a conversation. Ruflo never does a run's work and never calls a model: Happy does
 * the work, and Ruflo, given only its task and session tools, records each run and checkpoints
 * the conversation's session in a home of its own.
 *
 * This module is the only owner of Ruflo processes. It starts one MCP server per conversation in
 * its own process group with an environment built from nothing, records the group before using
 * it, stops the whole group and everything under it, and finds what an earlier daemon life left.
 * A machine switch outranks every conversation's own switch; limits on servers, runs per hour,
 * and eligible projects come next; a persisted circuit breaker comes last. Turning Ruflo off
 * mid-run hands each run back to Happy exactly once, and rollback removes everything Ruflo ever
 * wrote. With the machine switch off, no hook reads anything and no process starts.
 */
export class RufloModule implements AgentModule {
    readonly name = "ruflo";
    readonly migrations = rufloMigrations;

    readonly #config: ConfigModule;
    readonly #projects: ProjectsModule;
    readonly #durableFunctions: DurableFunctionsModule;
    /** This daemon life. Breaker leases and process records name it. */
    readonly #boot = createId();
    readonly #lock: AsyncLock = asyncLock({ reentry: "allow" });
    readonly #agentLock: MapAsyncLock<string> = mapAsyncLock<string>();
    readonly #live = new Map<string, LiveConversation>();
    /** Servers spawned and recorded but not yet through the handshake, by conversation. */
    readonly #starting = new Map<string, RufloStart>();
    readonly #conversations = new Map<string, boolean>();
    readonly #background = new Set<Promise<unknown>>();
    /** When this life began: runs recorded before it were left by an earlier life. */
    readonly #bootAt = Date.now();
    /**
     * Stop generations. Every full stop advances the machine's, every conversation stop that
     * conversation's. A start remembers both from before its decision and gives up if either has
     * moved, so a stop can never be overtaken by a start that was already under way (B2).
     */
    #generation = 0;
    readonly #conversationGenerations = new Map<string, number>();
    #context: Context | undefined;
    #paths: RufloPaths | undefined;
    #closed = false;

    constructor(
        config: ConfigModule,
        projects: ProjectsModule,
        durableFunctions: DurableFunctionsModule,
    ) {
        this.#config = config;
        this.#projects = projects;
        this.#durableFunctions = durableFunctions;
        durableFunctions.register({
            name: RUFLO_CONVERGE_FUNCTION,
            argumentsSchema: emptyArguments,
            resultSchema: Type.Null(),
            executor: async (ctx) => {
                if (!this.#config.rufloSettings.enabled) await this.#stopEverything(ctx, "off");
                return null;
            },
        });
        durableFunctions.register({
            name: RUFLO_ROLLBACK_FUNCTION,
            argumentsSchema: emptyArguments,
            resultSchema: Type.Null(),
            executor: async (ctx) => {
                // The immediate rollback normally finished already; then only stray processes are
                // left to look for, and switches set since then are not touched.
                if (existsSync(this.paths.home)) await this.#rollbackNow(ctx);
                else await this.#stopEverything(ctx, "rollback");
                return null;
            },
        });
    }

    readonly #hooks: AgentModuleHooks = {
        afterStart: (ctx) => {
            this.#runDetached(ctx, "recover", async (moduleCtx) => await this.#recover(moduleCtx));
        },
        beforeAgentLoop: (ctx, scope, loop) => {
            // The whole cost of Ruflo being off: one read of a value already in memory.
            if (!this.#config.rufloSettings.enabled) return;
            const agentId = scope.agent.id;
            const operationId = rufloLoopOperationId(agentId, loop.loopId);
            this.#runDetached(ctx, "begin", async (moduleCtx) => {
                await this.beginOperation(moduleCtx, agentId, operationId);
            });
        },
        afterAgentSettled: (ctx, scope, settlement) => {
            if (!this.#config.rufloSettings.enabled) return;
            const agentId = scope.agent.id;
            const operationId = rufloLoopOperationId(agentId, settlement.loopId);
            const failed = settlement.error !== undefined;
            this.#runDetached(ctx, "finish", async (moduleCtx) => {
                await this.finishOperation(moduleCtx, agentId, operationId, failed);
            });
        },
        agentArchived: (ctx, _scope, agent) => {
            if (!this.#live.has(agent.id) && !this.#starting.has(agent.id)) return;
            this.#runDetached(ctx, "archive", async (moduleCtx) => {
                await this.#stopConversation(moduleCtx, agent.id, "The conversation was archived.");
            });
        },
        agentErased: (ctx, _scope, agent) => {
            // A conversation that is gone for good takes its Ruflo home and switch with it.
            let home: string;
            try {
                home = rufloConversationPaths(this.paths, agent.id).root;
            } catch {
                return;
            }
            // At once, before anything is awaited: a run of this conversation that is starting
            // now must find its generation moved and its switch off, and give up (R4).
            this.#conversationGenerations.set(
                agent.id,
                (this.#conversationGenerations.get(agent.id) ?? 0) + 1,
            );
            this.#conversations.set(agent.id, false);
            this.#runDetached(ctx, "erase", async (moduleCtx) => {
                if (this.#live.has(agent.id) || this.#starting.has(agent.id)) {
                    await this.#stopConversation(
                        moduleCtx,
                        agent.id,
                        "The conversation was deleted.",
                    );
                }
                await writeRufloConversation(moduleCtx, agent.id, false, Date.now());
                if (existsSync(home)) await rm(home, { force: true, recursive: true });
            });
        },
    };

    /** Take the database and create the detached lifetime Ruflo's servers and stops belong to. */
    readonly beforeStart = (ctx: Context): AgentModuleHooks => {
        const database = agentDatabase(ctx);
        if (database === undefined) {
            throw new Error("Ruflo was started without an agent database.");
        }
        const detached = withAgentDatabase(detach(ctx).named("ruflo"), database);
        this.#context =
            ctx.lifetime === undefined ? detached : withLifetime(detached, ctx.lifetime);
        return this.#hooks;
    };

    /** Where Ruflo keeps everything it owns on this machine. */
    get paths(): RufloPaths {
        this.#paths ??= rufloPaths(this.#config.configuration.paths.rufloHome);
        return this.#paths;
    }

    /** Whether the pinned runtime is installed and runnable here. */
    runtimeInstalled(): boolean {
        if (process.platform === "win32") return false;
        return existsSync(this.paths.rufloJs) && existsSync(this.paths.node);
    }

    async status(ctx: Context): Promise<RufloStatus> {
        const settings = this.#config.rufloSettings;
        return {
            enabled: settings.enabled,
            runtime: this.runtimeInstalled() ? "installed" : "missing",
            breaker: (await readRufloBreaker(ctx)).phase,
            processes: [...this.#live.values()].map((live) => live.connection.pid),
            maxAgents: settings.maxAgents,
            maxOperationsPerHour: settings.maxOperationsPerHour,
        };
    }

    /**
     * What Ruflo would decide for one more run of a conversation, without taking anything: a
     * half-open breaker's probe stays free for the run that actually asks.
     */
    async verdict(ctx: Context, agentId: string): Promise<RufloVerdict> {
        return await this.#decide(ctx, agentId, undefined);
    }

    /**
     * Turn the machine switch on or off. Off stops every Ruflo process now, hands every run in
     * progress back to Happy, and is also scheduled durably, so a crash cannot leave Ruflo
     * running against the switch.
     */
    async setEnabled(ctx: Context, enabled: boolean): Promise<RufloStatus> {
        await this.#config.updateRuntimeRufloEnabled(ctx, enabled);
        if (!enabled) {
            try {
                await this.#durableFunctions.invoke(ctx, {
                    function: RUFLO_CONVERGE_FUNCTION,
                    arguments: {},
                    lockKeys: [RUFLO_LOCK_KEY],
                });
            } finally {
                // The switch is already off; Ruflo stops now even if scheduling the durable
                // second sweep failed.
                await this.#stopEverything(this.#moduleContext(ctx), "off");
            }
        }
        return await this.status(ctx);
    }

    async conversationEnabled(ctx: Context, agentId: string): Promise<boolean> {
        const cached = this.#conversations.get(agentId);
        if (cached !== undefined) return cached;
        const enabled = await readRufloConversation(ctx, agentId);
        this.#conversations.set(agentId, enabled);
        return enabled;
    }

    /** A conversation's own switch. Off stops only that conversation's Ruflo server. */
    async setConversationEnabled(ctx: Context, agentId: string, enabled: boolean): Promise<void> {
        rufloConversationPaths(this.paths, agentId);
        await writeRufloConversation(ctx, agentId, enabled, Date.now());
        this.#conversations.set(agentId, enabled);
        if (!enabled) {
            await this.#stopConversation(
                this.#moduleContext(ctx),
                agentId,
                "Ruflo was turned off for this conversation.",
            );
        }
    }

    /** Build the pinned runtime with `npm ci`, stopping any server that runs the old one. */
    async install(ctx: Context, toolchain?: RufloToolchain): Promise<RufloStatus> {
        const moduleCtx = this.#moduleContext(ctx);
        await this.#lock.runInLock(moduleCtx, async (lockCtx) => {
            if (this.#closed) throw new Error("Ruflo has already stopped.");
            await this.#stopEverything(lockCtx, "reinstall");
            await installRufloRuntime(this.paths, toolchain ?? resolveRufloToolchain());
        });
        moduleCtx.log.info(`ruflo:installed version=${RUFLO_VERSION}`);
        return await this.status(ctx);
    }

    /**
     * Undo Ruflo on this machine in one step: switch off, stop every Ruflo process, hand every
     * run back to Happy, and remove the runtime, every conversation's Ruflo home with its
     * `.claude-flow` store and its `policy-trust` material, and Ruflo's rows. Happy without
     * Ruflo is exactly Happy before it. The same work is scheduled durably, so it finishes even
     * if the daemon dies halfway.
     */
    async rollback(ctx: Context): Promise<RufloRollbackReport> {
        await this.#config.updateRuntimeRufloEnabled(ctx, false);
        await this.#durableFunctions.invoke(ctx, {
            function: RUFLO_ROLLBACK_FUNCTION,
            arguments: {},
            operationId: RUFLO_ROLLBACK_FUNCTION,
            lockKeys: [RUFLO_LOCK_KEY],
        });
        return await this.#rollbackNow(this.#moduleContext(ctx));
    }

    /**
     * Ruflo's part in one run starting. Records it once by operation ID: a repeated call, after a
     * crash or a retry, returns the first record and does nothing else. When Ruflo may not take
     * part, nothing happens, or the refusal is recorded when Ruflo was wanted but held back.
     */
    async beginOperation(
        ctx: Context,
        agentId: string,
        operationId: string,
    ): Promise<RufloOperation | undefined> {
        const ticket = this.#ticket(agentId);
        const probeOwner = `${this.#boot}:${operationId}`;
        return await this.#agentLock.runInLock(ctx, agentId, async (lockCtx) => {
            const existing = await readRufloOperation(lockCtx, operationId);
            if (existing !== undefined) return existing;
            const verdict = await this.#decide(lockCtx, agentId, probeOwner);
            const now = Date.now();
            if (!verdict.allowed) {
                if (SILENT_REFUSALS.has(verdict.refusal)) return undefined;
                return await this.#record(lockCtx, {
                    operationId,
                    agentId,
                    status: "done",
                    via: "native",
                    refusal: verdict.refusal,
                    createdAt: now,
                    updatedAt: now,
                });
            }
            const operation = await this.#record(lockCtx, {
                operationId,
                agentId,
                status: "running",
                via: "ruflo",
                createdAt: now,
                updatedAt: now,
            });
            let live: LiveConversation | undefined;
            try {
                live = await this.#ensureConversation(lockCtx, agentId, ticket);
                const created = await live.connection.call(
                    "task_create",
                    {
                        type: RUFLO_TASK_TYPE,
                        description: `${RUFLO_TASK_PREFIX}${operationId}`,
                        priority: "normal",
                    },
                    TOOL_TIMEOUT_MS,
                );
                await this.#breakerSucceeded(lockCtx, verdict.probe ? probeOwner : undefined);
                this.#touch(live);
                if (typeof created.taskId === "string") {
                    // Only while Ruflo still holds the run: a stop that handed it to Happy in the
                    // meantime wins, and this task is cancelled by the next reconciliation.
                    await attachRufloTask(lockCtx, operationId, created.taskId, Date.now());
                }
                return (await readRufloOperation(lockCtx, operationId)) ?? operation;
            } catch (error) {
                if (error instanceof RufloAgentLimitError) {
                    if (verdict.probe) await this.#breakerReleaseProbe(lockCtx, probeOwner);
                    const next: RufloOperation = {
                        ...operation,
                        status: "done",
                        via: "native",
                        refusal: "agentLimit",
                        updatedAt: Date.now(),
                    };
                    await updateRufloOperation(lockCtx, next);
                    return next;
                }
                const stopped =
                    error instanceof RufloStoppedError ||
                    live?.connection.stopRequested === true ||
                    this.#closed;
                // A server that died under the call is counted once, by its exit (I3).
                const died = live !== undefined && !live.connection.alive && !stopped;
                if (!stopped && !died) {
                    await this.#breakerFailed(
                        lockCtx,
                        describe(error),
                        verdict.probe ? probeOwner : undefined,
                    );
                } else if (died && verdict.probe) {
                    // The exit counts the death as an ordinary failure, which leaves a half-open
                    // breaker's phase alone; it is the probe's own failure, so it reopens it (R2).
                    await this.#breakerFailed(lockCtx, describe(error), probeOwner);
                } else if (verdict.probe) {
                    await this.#breakerReleaseProbe(lockCtx, probeOwner);
                }
                lockCtx.log.warn(`ruflo:begin-failed operation=${operationId} ${describe(error)}`);
                const next: RufloOperation = {
                    ...operation,
                    status: "done",
                    via: "native",
                    ...(stopped ? {} : { refusal: "rufloFailed" as const }),
                    updatedAt: Date.now(),
                };
                await updateRufloOperation(lockCtx, next);
                return next;
            }
        });
    }

    /**
     * Ruflo's part in one run ending: Ruflo closes its task, or, when Ruflo is gone or fails, the
     * record moves to Happy. Either way the record ends once and the run is never repeated.
     */
    async finishOperation(
        ctx: Context,
        agentId: string,
        operationId: string,
        failed: boolean,
    ): Promise<RufloOperation | undefined> {
        return await this.#agentLock.runInLock(ctx, agentId, async (lockCtx) => {
            const operation = await readRufloOperation(lockCtx, operationId);
            if (operation === undefined || operation.status === "done") return operation;
            const live = this.#live.get(agentId);
            const taskId = operation.taskId;
            if (
                live === undefined ||
                !live.connection.alive ||
                live.connection.stopRequested ||
                taskId === undefined
            ) {
                const next: RufloOperation = {
                    ...operation,
                    status: "done",
                    via: "native",
                    updatedAt: Date.now(),
                };
                await updateRufloOperation(lockCtx, next);
                return next;
            }
            try {
                await live.connection.call(
                    failed ? "task_cancel" : "task_complete",
                    failed
                        ? { taskId, reason: "The run ended with an error in Happy." }
                        : { taskId, result: { ok: true } },
                    TOOL_TIMEOUT_MS,
                );
                await this.#breakerSucceeded(lockCtx);
                const { taskId: _closed, ...rest } = operation;
                const next: RufloOperation = { ...rest, status: "done", updatedAt: Date.now() };
                await updateRufloOperation(lockCtx, next);
                this.#touch(live);
                return next;
            } catch (error) {
                // A stop is never a failure, and a death is counted once, by the exit.
                if (!live.connection.stopRequested && live.connection.alive) {
                    await this.#breakerFailed(lockCtx, describe(error));
                }
                const next: RufloOperation = {
                    ...operation,
                    status: "done",
                    via: "native",
                    updatedAt: Date.now(),
                };
                await updateRufloOperation(lockCtx, next);
                return next;
            }
        });
    }

    /**
     * Daemon shutdown: stop Ruflo gracefully and hand runs back; the switches stay as they are.
     * With no server running or starting there is nothing to do, and nothing is read: whatever an
     * earlier life left is the next life's recovery.
     */
    async close(ctx: Context): Promise<void> {
        const moduleCtx = this.#moduleContext(ctx);
        if (this.#closed) return;
        this.#closed = true;
        if (this.#live.size > 0 || this.#starting.size > 0) {
            await this.#stopEverything(moduleCtx, "close");
        }
        // Nothing this module started may touch the database after it has closed.
        await this.idle();
    }

    /** The decision, in the order that makes the machine switch outrank everything else. */
    /** `probeOwner` acquires: a half-open probe is granted to it. Without one, nothing is taken. */
    async #decide(
        ctx: Context,
        agentId: string,
        probeOwner: string | undefined,
    ): Promise<RufloVerdict> {
        const refuse = (refusal: RufloRefusal): RufloVerdict => ({ allowed: false, refusal });
        if (this.#closed) return refuse("closing");
        if (!this.runtimeInstalled()) return refuse("noRuntime");
        const settings = this.#config.rufloSettings;
        if (!settings.enabled) return refuse("turnedOff");
        if (!(await this.conversationEnabled(ctx, agentId))) return refuse("conversationOff");
        if (!(await this.#eligible(ctx, agentId, settings.projects))) {
            return refuse("projectNotEligible");
        }
        if (!this.#live.has(agentId) && this.#serverCount() >= settings.maxAgents) {
            return refuse("agentLimit");
        }
        const used = await countRufloOperationsSince(ctx, Date.now() - HOUR_MS);
        if (used >= settings.maxOperationsPerHour) return refuse("usageLimit");
        if (probeOwner === undefined) {
            const decision = rufloBreakerDecide(
                await readRufloBreaker(ctx),
                Date.now(),
                this.#boot,
                BREAKER,
            );
            return decision.kind === "refuse"
                ? refuse(decision.refusal)
                : { allowed: true, probe: decision.probe };
        }
        return await this.#updateBreaker(ctx, (state) => {
            const decision = rufloBreakerDecide(state, Date.now(), probeOwner, BREAKER);
            if (decision.kind === "refuse") return { result: refuse(decision.refusal) };
            if (!decision.probe) return { result: { allowed: true, probe: false } };
            return { next: decision.next, result: { allowed: true, probe: true } };
        });
    }

    async #eligible(ctx: Context, agentId: string, projects: readonly string[]): Promise<boolean> {
        if (projects.length === 0) return false;
        let project: { id: string; repositoryRef: string } | undefined;
        try {
            project = await this.#projects.projectForAgent(ctx, agentId);
        } catch {
            return false;
        }
        if (project === undefined) return false;
        const names = new Set(projects.map(trimSlash));
        return names.has(project.id) || names.has(trimSlash(project.repositoryRef));
    }

    async #record(ctx: Context, operation: RufloOperation): Promise<RufloOperation> {
        if (await insertRufloOperation(ctx, operation)) return operation;
        return (await readRufloOperation(ctx, operation.operationId)) ?? operation;
    }

    /** Conversations with a server running or starting: what the server limit counts. */
    #serverCount(): number {
        return new Set([...this.#live.keys(), ...this.#starting.keys()]).size;
    }

    /**
     * The conversation's server, started and recorded when it is not running yet. The limit is
     * checked and the start claimed in one synchronous step, so concurrent conversations cannot
     * overrun it. Only spawning and recording hold the module lock; the handshake does not, so a
     * stop never waits for a slow start: it stops the starting server instead.
     */
    async #ensureConversation(
        ctx: Context,
        agentId: string,
        ticket: string,
    ): Promise<LiveConversation> {
        const existing = this.#live.get(agentId);
        if (existing !== undefined && existing.connection.alive) return existing;
        if (!this.#stillWanted(agentId, ticket)) {
            throw new RufloStoppedError("Ruflo was stopped before it started.");
        }
        if (this.#serverCount() >= this.#config.rufloSettings.maxAgents) {
            throw new RufloAgentLimitError("Ruflo is already running as many servers as allowed.");
        }
        const start: RufloStart = { connection: undefined, cancelled: false };
        this.#starting.set(agentId, start);
        try {
            const connection = await this.#lock.runInLock(ctx, async (lockCtx) => {
                if (start.cancelled || !this.#stillWanted(agentId, ticket)) {
                    throw new RufloStoppedError("Ruflo was stopped before it started.");
                }
                const conversation = rufloConversationPaths(this.paths, agentId);
                const spawned = await RufloMcpConnection.spawn(this.paths, conversation);
                start.connection = spawned;
                if (start.cancelled) spawned.requestStop();
                try {
                    const row = await this.#processRowOf(spawned.pid);
                    await insertRufloProcess(lockCtx, {
                        pid: spawned.pid,
                        pgid: row.pgid,
                        startedAt: row.startedAt,
                        agentId,
                        boot: this.#boot,
                    });
                    if (row.pgid !== spawned.pid) {
                        // Every stop relies on the server leading its own group; one that does
                        // not is never used (I5).
                        throw new Error("Ruflo did not start in a process group of its own.");
                    }
                } catch (error) {
                    const requested = spawned.stopRequested;
                    spawned.requestStop();
                    // By its own handle first: a server outside its own group is outside every
                    // tree a stop may take, so nothing else would ever reach it (R3).
                    spawned.kill();
                    await this.#terminate(lockCtx, [{ pid: spawned.pid, pgid: spawned.pid }]);
                    if (requested) throw new RufloStoppedError("Ruflo was stopped while starting.");
                    throw error;
                }
                return spawned;
            });
            const live: LiveConversation = { agentId, connection, idle: undefined };
            this.#watchExit(live);
            try {
                await connection.initialize(STARTUP_TIMEOUT_MS);
            } catch (error) {
                // A handshake cut short by a stop, however the stop reached it, is never a failure.
                const requested = connection.stopRequested || !this.#stillWanted(agentId, ticket);
                connection.requestStop();
                await this.#terminate(ctx, [{ pid: connection.pid, pgid: connection.pid }]);
                if (requested) throw new RufloStoppedError("Ruflo was stopped while starting.");
                throw new Error(
                    `Ruflo did not start: ${describe(error)} ${connection.stderrTail.slice(-400)}`,
                    { cause: error },
                );
            }
            if (connection.stopRequested || !this.#stillWanted(agentId, ticket)) {
                connection.requestStop();
                await this.#terminate(ctx, [{ pid: connection.pid, pgid: connection.pid }]);
                throw new RufloStoppedError("Ruflo was stopped while starting.");
            }
            this.#live.set(agentId, live);
            ctx.log.info(`ruflo:started agent=${agentId} pid=${String(connection.pid)}`);
            await this.#reconcileStore(ctx, live);
            return live;
        } finally {
            if (this.#starting.get(agentId) === start) this.#starting.delete(agentId);
        }
    }

    /**
     * Cancel what Ruflo's store still holds as unfinished for runs Happy already owns. It is how a
     * task created just as Ruflo was switched off, or before a crash, stops lingering as pending.
     */
    async #reconcileStore(ctx: Context, live: LiveConversation): Promise<void> {
        try {
            await this.#cancelPendingTasks(
                ctx,
                live,
                "Happy finished this run without Ruflo.",
                Date.now() + CHECKPOINT_TIMEOUT_MS,
                true,
            );
        } catch (error) {
            ctx.log.warn(`ruflo:reconcile-incomplete agent=${live.agentId} ${describe(error)}`);
        }
    }

    /**
     * Cancel this conversation's pending Happy tasks in Ruflo's store and clear them from the
     * ledger. With `sparingHeld`, a task whose run Ruflo still holds is left alone.
     */
    async #cancelPendingTasks(
        ctx: Context,
        live: LiveConversation,
        reason: string,
        deadline: number,
        sparingHeld: boolean,
    ): Promise<void> {
        const left = () => Math.max(1, deadline - Date.now());
        const listed = await live.connection.call(
            "task_list",
            { status: "pending", type: RUFLO_TASK_TYPE, limit: RECONCILE_LIMIT },
            left(),
        );
        for (const task of rufloTasks(listed)) {
            if (Date.now() >= deadline) return;
            const operation =
                task.operationId === undefined
                    ? undefined
                    : await readRufloOperation(ctx, task.operationId);
            if (sparingHeld && operation?.status === "running" && operation.via === "ruflo") {
                continue;
            }
            await live.connection.call("task_cancel", { taskId: task.taskId, reason }, left());
            if (operation?.taskId === task.taskId) {
                const { taskId: _cancelled, ...rest } = operation;
                await updateRufloOperation(ctx, { ...rest, updatedAt: Date.now() });
            }
        }
    }

    /**
     * An exit nobody asked for, by a server that had started, is a Ruflo failure; its run goes to
     * Happy, and whatever it left in its group is stopped.
     */
    #watchExit(live: LiveConversation): void {
        void live.connection.exited.then(async (exit) => {
            const wasLive = this.#live.get(live.agentId) === live;
            if (wasLive) this.#live.delete(live.agentId);
            if (live.idle !== undefined) clearTimeout(live.idle);
            const ctx = this.#context;
            // An exit before the handshake finished is the start's to account for, once.
            if (ctx === undefined || !wasLive || exit.requested || this.#closed) return;
            const reason = `Ruflo exited on its own (${exit.signal ?? `exit ${String(exit.code)}`}).`;
            ctx.log.warn(`ruflo:exited agent=${live.agentId} ${reason}`);
            try {
                await this.#breakerFailed(ctx, reason);
                await this.#handOff(ctx, live.agentId);
                const pid = live.connection.pid;
                await this.#lock.runInLock(
                    ctx,
                    async (lockCtx) => await this.#terminate(lockCtx, [{ pid, pgid: pid }]),
                );
            } catch (error) {
                ctx.log.warn(`ruflo:exit-cleanup-failed agent=${live.agentId} ${describe(error)}`);
            }
        });
    }

    #touch(live: LiveConversation): void {
        if (live.idle !== undefined) clearTimeout(live.idle);
        live.idle = setTimeout(() => {
            const ctx = this.#context;
            if (ctx === undefined) return;
            this.#runDetached(ctx, "idle", async (moduleCtx) => {
                // A long run keeps its server: only a conversation with nothing in Ruflo is idle.
                // A switch that is off never keeps one, whatever it holds.
                const wanted =
                    this.#config.rufloSettings.enabled &&
                    this.#conversations.get(live.agentId) !== false;
                if (
                    wanted &&
                    (await listRunningRufloOperations(moduleCtx, live.agentId)).length > 0
                ) {
                    if (this.#live.get(live.agentId) === live) this.#touch(live);
                    return;
                }
                await this.#stopConversation(moduleCtx, live.agentId, "Ruflo was idle.");
            });
        }, IDLE_STOP_MS);
        live.idle.unref?.();
    }

    /**
     * Stop one conversation's server and only it: let Ruflo cancel the runs it still holds as
     * unfinished and checkpoint its session, hand those runs to Happy, then stop the process
     * group and everything it started. The exit is the supervisor's own and never a failure.
     */
    async #stopConversation(
        ctx: Context,
        agentId: string,
        reason: string,
    ): Promise<RufloStopReport> {
        // Any start of this conversation already under way gives up when it next looks (B2).
        this.#conversationGenerations.set(
            agentId,
            (this.#conversationGenerations.get(agentId) ?? 0) + 1,
        );
        // A start in progress is stopped too, before the lock: it may be waiting on its handshake.
        const start = this.#starting.get(agentId);
        this.#starting.delete(agentId);
        cancelStart(start);
        const starting = start?.connection;
        return await this.#lock.runInLock(ctx, async (lockCtx) => {
            const live = this.#live.get(agentId);
            if (live?.idle !== undefined) clearTimeout(live.idle);
            if (live !== undefined && live.connection.alive) {
                live.connection.requestStop();
                await this.#checkpoint(lockCtx, live, reason);
            }
            await this.#handOff(lockCtx, agentId);
            const records = (await listRufloProcesses(lockCtx)).filter(
                (record) => record.agentId === agentId,
            );
            // A record names a process only while its PID and start time still match (I1).
            const roots: RufloProcessRoot[] =
                records.length === 0
                    ? []
                    : rufloRecordedRoots(await readRufloProcessTable(), records);
            for (const connection of [live?.connection, starting]) {
                if (connection !== undefined) {
                    roots.push({ pid: connection.pid, pgid: connection.pid });
                }
            }
            const report = await this.#terminate(lockCtx, roots);
            if (this.#live.get(agentId) === live) this.#live.delete(agentId);
            if (report.signalled.length > 0) {
                lockCtx.log.info(
                    `ruflo:stopped agent=${agentId} signalled=${report.signalled.join(",")} killed=${report.killed.join(",")}`,
                );
            }
            return report;
        });
    }

    /** Ruflo's last bookkeeping before a stop, bounded so a stuck Ruflo cannot hold it up. */
    async #checkpoint(ctx: Context, live: LiveConversation, reason: string): Promise<void> {
        const deadline = Date.now() + CHECKPOINT_TIMEOUT_MS;
        try {
            await this.#cancelPendingTasks(
                ctx,
                live,
                `Handed back to Happy: ${reason}`,
                deadline,
                false,
            );
            await live.connection.call(
                "session_save",
                {
                    name: `happy-${live.agentId}-${String(Date.now())}`,
                    description: reason,
                    includeMemory: false,
                    includeTasks: true,
                    includeAgents: false,
                },
                Math.max(1, deadline - Date.now()),
            );
            await pruneCheckpoints(this.paths, live.agentId);
        } catch (error) {
            ctx.log.warn(`ruflo:checkpoint-incomplete agent=${live.agentId} ${describe(error)}`);
        }
    }

    /**
     * Every run Ruflo still held for a conversation, or for all of them, now belongs to Happy;
     * with `before`, only runs recorded before that time.
     */
    async #handOff(ctx: Context, agentId?: string, before?: number): Promise<void> {
        for (const operation of await listRunningRufloOperations(ctx, agentId)) {
            if (before !== undefined && operation.createdAt >= before) continue;
            await updateRufloOperation(ctx, {
                ...operation,
                status: "done",
                via: "native",
                updatedAt: Date.now(),
            });
        }
    }

    /**
     * Stop every Ruflo process this installation owns: the live servers gracefully, then
     * anything recorded by any daemon life and anything running this installation's runtime.
     */
    async #stopEverything(
        ctx: Context,
        reason: "off" | "close" | "reinstall" | "rollback",
    ): Promise<RufloStopReport> {
        // Every start already under way gives up when it next looks (B2).
        this.#generation++;
        for (const start of this.#starting.values()) cancelStart(start);
        this.#starting.clear();
        return await this.#lock.runInLock(ctx, async (lockCtx) => {
            const why =
                reason === "off"
                    ? "Ruflo was turned off on this computer."
                    : reason === "close"
                      ? "Happy Agent is stopping."
                      : reason === "reinstall"
                        ? "Ruflo is being reinstalled."
                        : "Ruflo is being removed from this computer.";
            const reports = await Promise.all(
                [...this.#live.keys()].map(
                    async (agentId) => await this.#stopConversation(lockCtx, agentId, why),
                ),
            );
            await this.#handOff(lockCtx);
            reports.push(await this.#reap(lockCtx, new Set()));
            return mergeReports(reports);
        });
    }

    /**
     * Stop what earlier daemon lives, or Ruflo on its own, left running, and forget it. `spare`
     * names this life's servers that must keep running.
     */
    async #reap(ctx: Context, spare: ReadonlySet<number>): Promise<RufloStopReport> {
        const records = await listRufloProcesses(ctx);
        if (records.length === 0 && !existsSync(this.paths.home)) {
            return { signalled: [], killed: [], survivors: [] };
        }
        const table = await readRufloProcessTable();
        const roots = [
            ...rufloRecordedRoots(
                table,
                records.filter((record) => !spare.has(record.pid)),
            ),
            ...rufloRuntimeRoots(table, this.paths.home, this.#runtimeExecutables()).filter(
                (root) => !spare.has(root.pid),
            ),
        ];
        const report = await this.#terminate(ctx, roots);
        const remaining = new Set(report.survivors);
        await deleteRufloProcesses(
            ctx,
            records
                .filter((record) => !spare.has(record.pid) && !remaining.has(record.pid))
                .map((record) => record.pid),
        );
        if (report.signalled.length > 0) {
            ctx.log.info(
                `ruflo:reaped signalled=${report.signalled.join(",")} killed=${report.killed.join(",")} survivors=${report.survivors.join(",")}`,
            );
        }
        return report;
    }

    async #terminate(ctx: Context, roots: readonly RufloProcessRoot[]): Promise<RufloStopReport> {
        const report = await terminateRufloProcesses(roots, {
            graceMs: STOP_GRACE_MS,
            readTable: readRufloProcessTable,
        });
        const gone = roots.map((root) => root.pid).filter((pid) => !report.survivors.includes(pid));
        await deleteRufloProcesses(ctx, gone);
        if (report.survivors.length > 0) {
            ctx.log.warn(`ruflo:survivors ${report.survivors.join(",")}`);
        }
        return report;
    }

    /**
     * A new daemon life: release a breaker probe the previous life held, hand any run it left
     * with Ruflo to Happy, and stop whatever Ruflo processes it left behind. Every Ruflo process
     * runs from the Ruflo home, so without one there is nothing to recover, and a machine that
     * never used Ruflo, or rolled it back, pays one directory check and nothing else.
     */
    async #recover(ctx: Context): Promise<void> {
        if (!existsSync(this.paths.home)) return;
        await this.#updateBreaker(ctx, (state) => {
            const next = rufloBreakerReleaseForeign(state, this.#boot);
            return next === state ? { result: undefined } : { next, result: undefined };
        });
        await this.#lock.runInLock(ctx, async (lockCtx) => {
            // Only what an earlier life left: a run this life has begun is its own.
            await this.#handOff(lockCtx, undefined, this.#bootAt);
            await pruneRufloOperations(lockCtx, Date.now() - LEDGER_RETENTION_MS);
            const spare = new Set<number>();
            for (const live of this.#live.values()) spare.add(live.connection.pid);
            for (const start of this.#starting.values()) {
                if (start.connection !== undefined) spare.add(start.connection.pid);
            }
            await this.#reap(lockCtx, spare);
        });
    }

    async #rollbackNow(ctx: Context): Promise<RufloRollbackReport> {
        return await this.#lock.runInLock(ctx, async (lockCtx) => {
            const report = await this.#stopEverything(lockCtx, "rollback");
            const removed: string[] = [];
            const paths = this.paths;
            // Each conversation's `policy-trust` lives in its own config home; removing them by
            // name first keeps that promise explicit even if the layout around them changes.
            for (const agentId of await listDirectory(paths.conversations)) {
                let conversation;
                try {
                    conversation = rufloConversationPaths(paths, agentId);
                } catch {
                    continue;
                }
                if (existsSync(conversation.policyTrust)) {
                    await rm(conversation.policyTrust, { force: true, recursive: true });
                    removed.push(conversation.policyTrust);
                }
            }
            if (existsSync(paths.home)) {
                await rm(paths.home, { force: true, recursive: true });
                removed.push(paths.home);
            }
            await finishAllRufloOperationsNatively(lockCtx, Date.now());
            await clearRufloConversations(lockCtx);
            await deleteRufloBreaker(lockCtx);
            this.#conversations.clear();
            lockCtx.log.info(`ruflo:rolled-back removed=${String(removed.length)}`);
            return { ...report, removed };
        });
    }

    async #processRowOf(pid: number): Promise<RufloProcessRow> {
        const row = (await readRufloProcessTable()).find((item) => item.pid === pid);
        if (row === undefined || row.zombie) throw new Error("Ruflo exited as soon as it started.");
        return row;
    }

    /** What a Ruflo process runs on: `bin/node`, and the real file it links to. */
    #runtimeExecutables(): string[] {
        const executables = [this.paths.node];
        try {
            executables.push(realpathSync(this.paths.node));
        } catch {
            // No runtime link: only processes started through it are recognised.
        }
        return executables;
    }

    /** The stop generations a start began under; it must give up when they move. */
    #ticket(agentId: string): string {
        return `${String(this.#generation)}:${String(this.#conversationGenerations.get(agentId) ?? 0)}`;
    }

    /** Whether a start that began under `ticket` may still bring its server up. */
    #stillWanted(agentId: string, ticket: string): boolean {
        return (
            !this.#closed &&
            this.#config.rufloSettings.enabled &&
            this.#conversations.get(agentId) !== false &&
            this.#ticket(agentId) === ticket
        );
    }

    async #breakerSucceeded(ctx: Context, probeOwner?: string): Promise<void> {
        await this.#updateBreaker(ctx, (state) => {
            const next = rufloBreakerSucceeded(state, probeOwner);
            return next === state ? { result: undefined } : { next, result: undefined };
        });
    }

    /** Give a probe back unused: a stop or a limit, not Ruflo, ended the attempt. */
    async #breakerReleaseProbe(ctx: Context, probeOwner: string): Promise<void> {
        await this.#updateBreaker(ctx, (state) => {
            if (state.probe?.owner !== probeOwner) return { result: undefined };
            const { probe: _probe, ...rest } = state;
            return { next: rest, result: undefined };
        });
    }

    async #breakerFailed(ctx: Context, reason: string, probeOwner?: string): Promise<void> {
        await this.#updateBreaker(ctx, (state) => ({
            next: rufloBreakerFailed(state, Date.now(), reason, BREAKER, probeOwner),
            result: undefined,
        }));
    }

    /** Read, decide, and compare-and-swap, again from a fresh read whenever another writer won. */
    async #updateBreaker<Result>(
        ctx: Context,
        change: (state: RufloBreakerState) => { next?: RufloBreakerState; result: Result },
    ): Promise<Result> {
        for (let attempt = 0; attempt < 16; attempt++) {
            const state = await readRufloBreaker(ctx);
            const { next, result } = change(state);
            if (next === undefined) return result;
            if (await swapRufloBreaker(ctx, state, next)) return result;
        }
        throw new Error("The Ruflo breaker kept changing underneath this update.");
    }

    /** Work that outlives the hook or call that asked for it runs on the module's own lifetime. */
    #runDetached(ctx: Context, name: string, work: (ctx: Context) => Promise<unknown>): void {
        const moduleCtx = this.#moduleContext(ctx);
        const running = work(moduleCtx)
            .catch((error: unknown) => {
                moduleCtx.log.warn(`ruflo:${name}-failed ${describe(error)}`);
            })
            .finally(() => this.#background.delete(running));
        this.#background.add(running);
    }

    /** Settle background work; for tests and for callers that must observe its effects. */
    async idle(): Promise<void> {
        while (this.#background.size > 0) await Promise.allSettled(this.#background);
    }

    #moduleContext(fallback: Context): Context {
        return this.#context ?? fallback;
    }
}

/** The operation ID of one agent loop: stable across a restart that resumes the same loop. */
export function rufloLoopOperationId(agentId: string, loopId: string): string {
    return `loop:${agentId}:${loopId}`;
}

/** The tasks in a `task_list` answer, with the operation each belongs to when Happy made it. */
function rufloTasks(listed: Record<string, unknown>): { taskId: string; operationId?: string }[] {
    const tasks = Array.isArray(listed.tasks) ? (listed.tasks as unknown[]) : [];
    const result: { taskId: string; operationId?: string }[] = [];
    for (const task of tasks) {
        if (typeof task !== "object" || task === null) continue;
        const { taskId, description } = task as { taskId?: unknown; description?: unknown };
        if (typeof taskId !== "string") continue;
        result.push(
            typeof description === "string" && description.startsWith(RUFLO_TASK_PREFIX)
                ? { taskId, operationId: description.slice(RUFLO_TASK_PREFIX.length) }
                : { taskId },
        );
    }
    return result;
}

function mergeReports(reports: readonly RufloStopReport[]): RufloStopReport {
    return {
        signalled: [...new Set(reports.flatMap((report) => report.signalled))],
        killed: [...new Set(reports.flatMap((report) => report.killed))],
        survivors: [...new Set(reports.flatMap((report) => report.survivors))],
    };
}

/**
 * Keep a conversation's newest checkpoints in Ruflo's session store and remove the rest. Ruflo
 * names each `session-<ms>-<id>.json`; the store belongs to this conversation alone, so every
 * session in it is one of Happy's checkpoints.
 */
async function pruneCheckpoints(paths: RufloPaths, agentId: string): Promise<void> {
    const sessions = join(
        rufloConversationPaths(paths, agentId).project,
        ".claude-flow",
        "sessions",
    );
    const time = (name: string) => Number(/^session-(\d+)-/.exec(name)?.[1] ?? 0);
    const ours = (await listDirectory(sessions))
        .filter((name) => /^session-\d+-[\w-]+\.json$/.test(name))
        .sort((a, b) => time(a) - time(b));
    for (const name of ours.slice(0, Math.max(0, ours.length - CHECKPOINTS_KEPT))) {
        await rm(join(sessions, name), { force: true });
    }
}

async function listDirectory(directory: string): Promise<string[]> {
    const { readdir } = await import("node:fs/promises");
    try {
        return await readdir(directory);
    } catch {
        return [];
    }
}

function trimSlash(value: string): string {
    return value.length > 1 && value.endsWith("/") ? value.slice(0, -1) : value;
}

function describe(error: unknown): string {
    return (error instanceof Error ? error.message : String(error)).slice(0, 1_024);
}
