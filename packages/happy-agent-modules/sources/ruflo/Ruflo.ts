import { Type, type Static } from "@sinclair/typebox";

/** The one Ruflo release Happy Agent runs. Changing it means a new lock and a new review. */
export const RUFLO_VERSION = "3.82.0";

/** npm's integrity for `ruflo@3.82.0`, as `runtime/package-lock.json` pins it. */
export const RUFLO_INTEGRITY =
    "sha512-+UDc5p3diP/ZFYdulw5c1lc7hllP6deCWWmSASaYZ42yznyktGfRXSQZJcZmn589XUYMWHAFNYYn/l+2W2JupQ==";

/** npm's integrity for `@claude-flow/cli@3.82.0`, the engine the wrapper loads. */
export const RUFLO_CLI_INTEGRITY =
    "sha512-3HY+Bc/CkjTXqm0LC2r4Qendp5P9SJ3okBLL2N7E3Bz+QfJ58OkcAi4hbvLtzNcYYXMTyOb2CACsjm0kVRTz+A==";

/**
 * The only Ruflo tools Happy Agent ever calls. Ruflo registers every tool internally whatever
 * `--tools` advertises, so this list, enforced by the one client that owns the server's standard
 * input, is what keeps `managed_agent_*`, `agent_execute`, providers, and every other tool that
 * would reach a model, a shell, or the network unreachable.
 */
export const RUFLO_ALLOWED_TOOLS = [
    "task_create",
    "task_complete",
    "task_cancel",
    "task_list",
    "session_save",
] as const;

export type RufloAllowedTool = (typeof RUFLO_ALLOWED_TOOLS)[number];

/** Why Ruflo did not take part in a run, in the order the supervisor decides it. */
export const rufloRefusalSchema = Type.Union([
    Type.Literal("noRuntime"),
    Type.Literal("turnedOff"),
    Type.Literal("conversationOff"),
    Type.Literal("projectNotEligible"),
    Type.Literal("agentLimit"),
    Type.Literal("usageLimit"),
    Type.Literal("breakerOpen"),
    Type.Literal("halfOpenProbeBusy"),
    /** Ruflo was allowed but failed to start or to record the run; the breaker counted it. */
    Type.Literal("rufloFailed"),
    Type.Literal("closing"),
]);
export type RufloRefusal = Static<typeof rufloRefusalSchema>;

/** A decision: Ruflo may run (as the half-open breaker's one probe, perhaps), or why not. */
export type RufloVerdict =
    | { readonly allowed: true; readonly probe: boolean }
    | { readonly allowed: false; readonly refusal: RufloRefusal };

export const rufloBreakerPhaseSchema = Type.Union([
    Type.Literal("closed"),
    Type.Literal("open"),
    Type.Literal("half_open"),
]);
export type RufloBreakerPhase = Static<typeof rufloBreakerPhaseSchema>;

/**
 * The persisted circuit breaker. `probe` is a lease, never a flag: it names the process life
 * that holds it and expires on its own, so a daemon that dies holding the probe cannot keep
 * Ruflo shut. `version` makes every change a compare-and-swap.
 */
export const rufloBreakerStateSchema = Type.Object(
    {
        phase: rufloBreakerPhaseSchema,
        failures: Type.Integer({ minimum: 0 }),
        openedAt: Type.Integer({ minimum: 0 }),
        probe: Type.Optional(
            Type.Object(
                {
                    owner: Type.String({ minLength: 1, maxLength: 320 }),
                    leaseUntil: Type.Integer({ minimum: 0 }),
                },
                { additionalProperties: false },
            ),
        ),
        lastFailure: Type.Optional(Type.String({ maxLength: 1_024 })),
        version: Type.Integer({ minimum: 0 }),
    },
    { additionalProperties: false },
);
export type RufloBreakerState = Static<typeof rufloBreakerStateSchema>;

/** One Ruflo process this installation started, recorded before anything else uses it. */
export const rufloProcessRecordSchema = Type.Object(
    {
        pid: Type.Integer({ minimum: 1 }),
        pgid: Type.Integer({ minimum: 1 }),
        /** The process's start time as `ps` reports it: with the PID, its identity. */
        startedAt: Type.String({ minLength: 1, maxLength: 64 }),
        agentId: Type.String({ minLength: 1, maxLength: 64 }),
        /** The daemon life that started it. A record from another life is always an orphan. */
        boot: Type.String({ minLength: 1, maxLength: 64 }),
    },
    { additionalProperties: false },
);
export type RufloProcessRecord = Static<typeof rufloProcessRecordSchema>;

export const rufloOperationViaSchema = Type.Union([Type.Literal("ruflo"), Type.Literal("native")]);
export type RufloOperationVia = Static<typeof rufloOperationViaSchema>;

/**
 * One run of a conversation, keyed by an operation ID that never repeats. Ruflo only records and
 * checkpoints it; Happy always does the work. `via` says who holds the record now, and moves from
 * `ruflo` to `native` once when Ruflo is turned off mid-run, so the run is never started twice.
 */
export const rufloOperationSchema = Type.Object(
    {
        operationId: Type.String({ minLength: 1, maxLength: 256 }),
        agentId: Type.String({ minLength: 1, maxLength: 64 }),
        status: Type.Union([Type.Literal("running"), Type.Literal("done")]),
        via: rufloOperationViaSchema,
        refusal: Type.Optional(rufloRefusalSchema),
        /** Ruflo's task for this run, while Ruflo's store may still hold it as unfinished. */
        taskId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
        createdAt: Type.Integer({ minimum: 0 }),
        updatedAt: Type.Integer({ minimum: 0 }),
    },
    { additionalProperties: false },
);
export type RufloOperation = Static<typeof rufloOperationSchema>;

export const rufloStatusSchema = Type.Object(
    {
        enabled: Type.Boolean(),
        runtime: Type.Union([Type.Literal("missing"), Type.Literal("installed")]),
        breaker: rufloBreakerPhaseSchema,
        processes: Type.Array(Type.Integer({ minimum: 1 })),
        maxAgents: Type.Integer({ minimum: 1 }),
        maxOperationsPerHour: Type.Integer({ minimum: 1 }),
    },
    { additionalProperties: false },
);
export type RufloStatus = Static<typeof rufloStatusSchema>;

/** What a stop did: who got SIGTERM, who needed SIGKILL, and anything still alive after both. */
export interface RufloStopReport {
    readonly signalled: readonly number[];
    readonly killed: readonly number[];
    readonly survivors: readonly number[];
}

export interface RufloRollbackReport extends RufloStopReport {
    readonly removed: readonly string[];
}
