import { agentDatabaseRows, agentDatabaseRun } from "@slopus/happy-agent-base";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";

import { rufloBreakerStateSchema, type RufloBreakerState } from "../Ruflo.js";
import { RUFLO_BREAKER_INITIAL } from "../impl/rufloBreaker.js";
import { RUFLO_STATE_TABLE } from "../RufloMigrations.js";

const BREAKER_KEY = "breaker";

/** The stored breaker, or a closed one when none was ever stored or the row is unreadable. */
export async function readRufloBreaker(ctx: Context): Promise<RufloBreakerState> {
    const rows = await agentDatabaseRows<{ value_json: string; version: number }>(
        ctx.db,
        sql`SELECT value_json, version FROM ${sql.raw(RUFLO_STATE_TABLE)}
            WHERE state_key = ${BREAKER_KEY} LIMIT 1`,
    );
    const row = rows[0];
    if (row === undefined) return RUFLO_BREAKER_INITIAL;
    let value: unknown;
    try {
        value = { ...(JSON.parse(row.value_json) as object), version: Number(row.version) };
    } catch {
        value = undefined;
    }
    return Value.Check(rufloBreakerStateSchema, value)
        ? value
        : { ...RUFLO_BREAKER_INITIAL, version: Number(row.version) };
}

/**
 * Store `next` only if the stored breaker is still at `expected.version`; say whether it was.
 * Every change is this compare-and-swap, so two writers can never both take the one probe.
 */
export async function swapRufloBreaker(
    ctx: Context,
    expected: RufloBreakerState,
    next: RufloBreakerState,
): Promise<boolean> {
    const { version: _version, ...value } = next;
    const json = JSON.stringify(value);
    const version = expected.version + 1;
    if (expected.version === 0) {
        const inserted = await agentDatabaseRows<{ version: number }>(
            ctx.db,
            sql`INSERT INTO ${sql.raw(RUFLO_STATE_TABLE)} (state_key, value_json, version)
                VALUES (${BREAKER_KEY}, ${json}, ${version})
                ON CONFLICT (state_key) DO NOTHING
                RETURNING version`,
        );
        return inserted.length === 1;
    }
    const updated = await agentDatabaseRows<{ version: number }>(
        ctx.db,
        sql`UPDATE ${sql.raw(RUFLO_STATE_TABLE)}
            SET value_json = ${json}, version = ${version}
            WHERE state_key = ${BREAKER_KEY} AND version = ${expected.version}
            RETURNING version`,
    );
    return updated.length === 1;
}

/** Forget the breaker entirely: the next read is closed with no history. */
export async function deleteRufloBreaker(ctx: Context): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`DELETE FROM ${sql.raw(RUFLO_STATE_TABLE)} WHERE state_key = ${BREAKER_KEY}`,
    );
}
