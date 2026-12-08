import { agentDatabaseRows, agentDatabaseRun } from "@slopus/happy-agent-base";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";

import { rufloOperationSchema, type RufloOperation } from "../Ruflo.js";
import { RUFLO_OPERATION_TABLE } from "../RufloMigrations.js";

interface OperationRow {
    operation_id: string;
    agent_id: string;
    status: string;
    via: string;
    refusal: string | null;
    task_id: string | null;
    created_at: number;
    updated_at: number;
}

const COLUMNS = sql.raw(
    "operation_id, agent_id, status, via, refusal, task_id, created_at, updated_at",
);

function decode(row: OperationRow): RufloOperation {
    const operation = {
        operationId: row.operation_id,
        agentId: row.agent_id,
        status: row.status,
        via: row.via,
        ...(row.refusal === null ? {} : { refusal: row.refusal }),
        ...(row.task_id === null ? {} : { taskId: row.task_id }),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
    };
    if (!Value.Check(rufloOperationSchema, operation)) {
        throw new Error("A stored Ruflo operation is invalid.");
    }
    return operation;
}

export async function readRufloOperation(
    ctx: Context,
    operationId: string,
): Promise<RufloOperation | undefined> {
    const rows = await agentDatabaseRows<OperationRow>(
        ctx.db,
        sql`SELECT ${COLUMNS} FROM ${sql.raw(RUFLO_OPERATION_TABLE)}
            WHERE operation_id = ${operationId} LIMIT 1`,
    );
    return rows[0] === undefined ? undefined : decode(rows[0]);
}

/** Record an operation the first time only; say whether this call is the one that did. */
export async function insertRufloOperation(
    ctx: Context,
    operation: RufloOperation,
): Promise<boolean> {
    const inserted = await agentDatabaseRows<{ operation_id: string }>(
        ctx.db,
        sql`INSERT INTO ${sql.raw(RUFLO_OPERATION_TABLE)} (${COLUMNS})
            VALUES (${operation.operationId}, ${operation.agentId}, ${operation.status},
                ${operation.via}, ${operation.refusal ?? null}, ${operation.taskId ?? null},
                ${operation.createdAt}, ${operation.updatedAt})
            ON CONFLICT (operation_id) DO NOTHING
            RETURNING operation_id`,
    );
    return inserted.length === 1;
}

/** Replace the mutable part of an operation: who holds it, whether it is done, its task. */
export async function updateRufloOperation(ctx: Context, operation: RufloOperation): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`UPDATE ${sql.raw(RUFLO_OPERATION_TABLE)}
            SET status = ${operation.status}, via = ${operation.via},
                refusal = ${operation.refusal ?? null}, task_id = ${operation.taskId ?? null},
                updated_at = ${operation.updatedAt}
            WHERE operation_id = ${operation.operationId}`,
    );
}

/** Operations still running, for one conversation or for all of them. */
export async function listRunningRufloOperations(
    ctx: Context,
    agentId?: string,
): Promise<RufloOperation[]> {
    const rows = await agentDatabaseRows<OperationRow>(
        ctx.db,
        agentId === undefined
            ? sql`SELECT ${COLUMNS} FROM ${sql.raw(RUFLO_OPERATION_TABLE)}
                  WHERE status = 'running' ORDER BY created_at, operation_id`
            : sql`SELECT ${COLUMNS} FROM ${sql.raw(RUFLO_OPERATION_TABLE)}
                  WHERE agent_id = ${agentId} AND status = 'running'
                  ORDER BY created_at, operation_id`,
    );
    return rows.map(decode);
}

/** How many runs Ruflo took on since `since`, handed off or not: what the hourly limit counts. */
export async function countRufloOperationsSince(ctx: Context, since: number): Promise<number> {
    const rows = await agentDatabaseRows<{ count: number }>(
        ctx.db,
        sql`SELECT COUNT(*) AS count FROM ${sql.raw(RUFLO_OPERATION_TABLE)}
            WHERE refusal IS NULL AND created_at >= ${since}`,
    );
    return Number(rows[0]?.count ?? 0);
}

/** Hand every operation still running to Happy, closing it there; used by rollback. */
export async function finishAllRufloOperationsNatively(ctx: Context, now: number): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`UPDATE ${sql.raw(RUFLO_OPERATION_TABLE)}
            SET status = 'done', via = 'native', task_id = NULL, updated_at = ${now}
            WHERE status = 'running' OR task_id IS NOT NULL`,
    );
}

/**
 * Attach Ruflo's task to a run only while Ruflo still holds the run. A stop that handed the run
 * to Happy in between wins, and the task is left for reconciliation to cancel.
 */
export async function attachRufloTask(
    ctx: Context,
    operationId: string,
    taskId: string,
    now: number,
): Promise<boolean> {
    const updated = await agentDatabaseRows<{ operation_id: string }>(
        ctx.db,
        sql`UPDATE ${sql.raw(RUFLO_OPERATION_TABLE)}
            SET task_id = ${taskId}, updated_at = ${now}
            WHERE operation_id = ${operationId} AND status = 'running' AND via = 'ruflo'
            RETURNING operation_id`,
    );
    return updated.length === 1;
}

/** Forget finished runs last touched before `before`; running ones are always kept. */
export async function pruneRufloOperations(ctx: Context, before: number): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`DELETE FROM ${sql.raw(RUFLO_OPERATION_TABLE)}
            WHERE status = 'done' AND updated_at < ${before}`,
    );
}
