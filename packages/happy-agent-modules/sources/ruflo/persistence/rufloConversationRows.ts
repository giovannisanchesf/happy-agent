import { agentDatabaseRows, agentDatabaseRun } from "@slopus/happy-agent-base";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";

import { RUFLO_CONVERSATION_TABLE } from "../RufloMigrations.js";

/** A conversation's own switch; a conversation that never set one is off. */
export async function readRufloConversation(ctx: Context, agentId: string): Promise<boolean> {
    const rows = await agentDatabaseRows<{ enabled: number }>(
        ctx.db,
        sql`SELECT enabled FROM ${sql.raw(RUFLO_CONVERSATION_TABLE)}
            WHERE agent_id = ${agentId} LIMIT 1`,
    );
    return Number(rows[0]?.enabled ?? 0) === 1;
}

export async function writeRufloConversation(
    ctx: Context,
    agentId: string,
    enabled: boolean,
    now: number,
): Promise<void> {
    if (!enabled) {
        await agentDatabaseRun(
            ctx.db,
            sql`DELETE FROM ${sql.raw(RUFLO_CONVERSATION_TABLE)} WHERE agent_id = ${agentId}`,
        );
        return;
    }
    await agentDatabaseRun(
        ctx.db,
        sql`INSERT INTO ${sql.raw(RUFLO_CONVERSATION_TABLE)} (agent_id, enabled, updated_at)
            VALUES (${agentId}, 1, ${now})
            ON CONFLICT (agent_id) DO UPDATE SET enabled = 1, updated_at = EXCLUDED.updated_at`,
    );
}

export async function clearRufloConversations(ctx: Context): Promise<void> {
    await agentDatabaseRun(ctx.db, sql`DELETE FROM ${sql.raw(RUFLO_CONVERSATION_TABLE)}`);
}
