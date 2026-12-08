import {
    agentDatabaseRun,
    type AgentDatabase,
    type AgentDatabaseFacade,
    type AgentModuleMigration,
} from "@slopus/happy-agent-base";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";

export const RUFLO_STATE_TABLE = "happy_agent_ruflo_state";
export const RUFLO_PROCESS_TABLE = "happy_agent_ruflo_process";
export const RUFLO_CONVERSATION_TABLE = "happy_agent_ruflo_conversation";
export const RUFLO_OPERATION_TABLE = "happy_agent_ruflo_operation";

/**
 * Four small tables. `state` holds the circuit breaker under a version that every change
 * compares and swaps. `process` names each Ruflo process group the supervisor started, written
 * before the process is used, so a later daemon life can find and stop it. `conversation` holds
 * each conversation's own switch, off unless set. `operation` is the ledger that keeps every run
 * recorded exactly once, by Ruflo or natively.
 */
export const rufloMigrations: readonly AgentModuleMigration[] = [
    [
        "001-ruflo",
        async (_ctx: Context, database: AgentDatabaseFacade<AgentDatabase>): Promise<void> => {
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE ${sql.raw(RUFLO_STATE_TABLE)} (
                    state_key TEXT PRIMARY KEY,
                    value_json TEXT NOT NULL,
                    version INTEGER NOT NULL
                )`,
            );
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE ${sql.raw(RUFLO_PROCESS_TABLE)} (
                    pid INTEGER PRIMARY KEY,
                    pgid INTEGER NOT NULL,
                    started_at TEXT NOT NULL,
                    agent_id TEXT NOT NULL,
                    boot TEXT NOT NULL
                )`,
            );
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE ${sql.raw(RUFLO_CONVERSATION_TABLE)} (
                    agent_id TEXT PRIMARY KEY,
                    enabled INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                )`,
            );
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE ${sql.raw(RUFLO_OPERATION_TABLE)} (
                    operation_id TEXT PRIMARY KEY,
                    agent_id TEXT NOT NULL,
                    status TEXT NOT NULL,
                    via TEXT NOT NULL,
                    refusal TEXT,
                    task_id TEXT,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                )`,
            );
            await agentDatabaseRun(
                database,
                sql`CREATE INDEX happy_agent_ruflo_operation_agent
                    ON ${sql.raw(RUFLO_OPERATION_TABLE)} (agent_id, status)`,
            );
            await agentDatabaseRun(
                database,
                sql`CREATE INDEX happy_agent_ruflo_operation_created
                    ON ${sql.raw(RUFLO_OPERATION_TABLE)} (created_at)`,
            );
        },
    ],
];
