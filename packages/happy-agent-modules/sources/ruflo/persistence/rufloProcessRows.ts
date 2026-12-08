import { agentDatabaseRows, agentDatabaseRun } from "@slopus/happy-agent-base";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";

import type { RufloProcessRecord } from "../Ruflo.js";
import { RUFLO_PROCESS_TABLE } from "../RufloMigrations.js";

export async function insertRufloProcess(ctx: Context, record: RufloProcessRecord): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`INSERT INTO ${sql.raw(RUFLO_PROCESS_TABLE)} (pid, pgid, started_at, agent_id, boot)
            VALUES (${record.pid}, ${record.pgid}, ${record.startedAt}, ${record.agentId}, ${record.boot})
            ON CONFLICT (pid) DO UPDATE SET
                pgid = EXCLUDED.pgid,
                started_at = EXCLUDED.started_at,
                agent_id = EXCLUDED.agent_id,
                boot = EXCLUDED.boot`,
    );
}

export async function listRufloProcesses(ctx: Context): Promise<RufloProcessRecord[]> {
    const rows = await agentDatabaseRows<{
        pid: number;
        pgid: number;
        started_at: string;
        agent_id: string;
        boot: string;
    }>(
        ctx.db,
        sql`SELECT pid, pgid, started_at, agent_id, boot FROM ${sql.raw(RUFLO_PROCESS_TABLE)}
            ORDER BY pid`,
    );
    return rows.map((row) => ({
        pid: Number(row.pid),
        pgid: Number(row.pgid),
        startedAt: row.started_at,
        agentId: row.agent_id,
        boot: row.boot,
    }));
}

export async function deleteRufloProcesses(ctx: Context, pids: readonly number[]): Promise<void> {
    for (const pid of pids) {
        await agentDatabaseRun(
            ctx.db,
            sql`DELETE FROM ${sql.raw(RUFLO_PROCESS_TABLE)} WHERE pid = ${pid}`,
        );
    }
}
