import { readFileSync, statSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import {
    acpDiscoverModels,
    type ForeignAgentModel,
    type SessionReasoningEffort,
} from "@slopus/happy-providers";

import type { HappyAgentConfiguration } from "../ConfigModule.js";
import {
    foreignAgentDirectory,
    foreignAgentStart,
    type ForeignAgentRoute,
} from "./createForeignAgentProvider.js";
import { pickHarnessModels } from "./harnesses.js";

/** Every effort Happy names; a `Record` so a new one fails to compile until it is listed here. */
const EFFORTS: Readonly<Record<SessionReasoningEffort, true>> = {
    off: true,
    minimal: true,
    low: true,
    medium: true,
    high: true,
    xhigh: true,
    max: true,
};
const effortSchema = Type.Union(
    (Object.keys(EFFORTS) as SessionReasoningEffort[]).map((effort) => Type.Literal(effort)),
);
/** One model as `modelsFromSelector` reports it. Only what the catalog relies on is checked. */
const reportedModelSchema = Type.Object({
    id: Type.String({ minLength: 1 }),
    name: Type.String(),
    effortLevels: Type.Array(effortSchema, { minItems: 1 }),
    defaultEffort: effortSchema,
    contextWindow: Type.Integer({ minimum: 1 }),
    serviceTiers: Type.Optional(Type.Array(Type.String())),
});

/**
 * The usable models in a report: each one checked on its own, so one malformed entry is left out
 * rather than costing the harness every model; a model without a name shows its ID. Undefined
 * when nothing usable remains, so the assumed list stands.
 */
function usableReportedModels(report: unknown): readonly ForeignAgentModel[] | undefined {
    if (!Array.isArray(report)) return undefined;
    const models = report
        .filter((model) => Value.Check(reportedModelSchema, model))
        // A default the model does not offer would be announced and then refused.
        .filter((model) => model.effortLevels.includes(model.defaultEffort))
        .map((model) => (model.name.length === 0 ? { ...model, name: model.id } : model));
    return models.length === 0 ? undefined : models;
}

/** The models one route last reported, read again only when the file changes. */
const cached = new Map<
    string,
    { readonly mtimeMs: number; readonly models: readonly ForeignAgentModel[] | undefined }
>();

function modelsPath(agentHome: string, route: ForeignAgentRoute): string {
    return join(foreignAgentDirectory(agentHome, route), "models.json");
}

/**
 * The models one route offers, with current Codex generations first, then picked and ordered by the
 * harness's `include_models` and `exclude_models`: what the agent reported when it was last
 * asked, or its built-in list until it has answered once. OpenCode and ACP agents have no built-in
 * list and offer nothing until they answer.
 */
export function foreignAgentModels(
    agentHome: string,
    route: ForeignAgentRoute,
): readonly ForeignAgentModel[] {
    const models = reportedModels(modelsPath(agentHome, route)) ?? route.agent.models;
    const current =
        route.agent.type === "codex-cli"
            ? models
                  .filter((model) => !/^codex-cli\/gpt-5\.6(?:-|$)/u.test(model.id))
                  .toSorted((left, right) => {
                      const leftVersion = /^codex-cli\/gpt-(\d+)(?:\.(\d+))?/u.exec(left.id);
                      const rightVersion = /^codex-cli\/gpt-(\d+)(?:\.(\d+))?/u.exec(right.id);
                      if (leftVersion === null) return rightVersion === null ? 0 : 1;
                      if (rightVersion === null) return -1;
                      return (
                          Number(rightVersion[1]) - Number(leftVersion[1]) ||
                          Number(rightVersion[2] ?? 0) - Number(leftVersion[2] ?? 0)
                      );
                  })
            : models;
    return pickHarnessModels(current, route.harness.includeModels, route.harness.excludeModels);
}

function reportedModels(path: string): readonly ForeignAgentModel[] | undefined {
    let mtimeMs: number;
    try {
        mtimeMs = statSync(path).mtimeMs;
    } catch {
        return undefined;
    }
    const hit = cached.get(path);
    if (hit?.mtimeMs === mtimeMs) return hit.models;
    try {
        const models = usableReportedModels(JSON.parse(readFileSync(path, "utf8")));
        cached.set(path, { mtimeMs, models });
        return models;
    } catch {
        return undefined;
    }
}

/** The work on each report file, one change at a time, so no answer lands out of order. */
const queues = new Map<string, Promise<unknown>>();
/** How many times each report was dropped; an ask started before a drop never writes. */
const drops = new Map<string, number>();

function inTurn<T>(path: string, work: () => Promise<T>): Promise<T> {
    const turn = (queues.get(path) ?? Promise.resolve()).then(work, work);
    const settled = turn.then(
        () => undefined,
        () => undefined,
    );
    queues.set(path, settled);
    void settled.then(() => {
        if (queues.get(path) === settled) queues.delete(path);
    });
    return turn;
}

/**
 * Drop what the agent last reported, because the account signed in to another login whose models
 * and speeds may differ; until the agent answers again its assumed list stands. It takes effect at
 * once, without waiting for an ask already running, whose answer is then discarded. True when a
 * report was dropped.
 */
export async function forgetForeignAgentModels(
    configuration: HappyAgentConfiguration,
    route: ForeignAgentRoute,
): Promise<boolean> {
    const path = modelsPath(configuration.paths.agentHome, route);
    drops.set(path, (drops.get(path) ?? 0) + 1);
    try {
        statSync(path);
    } catch {
        return false;
    }
    await rm(path, { force: true });
    return true;
}

/**
 * Ask the agent which models its signed-in account serves and remember the answer. An agent that
 * reports none, or cannot be asked, keeps what was known. Asks for one account run in turn, after
 * any earlier ask or drop. True when the remembered answer changed.
 */
export function refreshForeignAgentModels(
    configuration: HappyAgentConfiguration,
    route: ForeignAgentRoute,
): Promise<boolean> {
    const agentHome = configuration.paths.agentHome;
    const path = modelsPath(agentHome, route);
    // Taken when the ask is made, not when its turn comes, so a drop after it always wins.
    const dropped = drops.get(path) ?? 0;
    const current = (): boolean => (drops.get(path) ?? 0) === dropped;
    return inTurn(path, async () => {
        const cwd = join(foreignAgentDirectory(agentHome, route), "detached");
        await mkdir(cwd, { recursive: true, mode: 0o700 });
        const values = await acpDiscoverModels(route.agent.connect(foreignAgentStart(route)), cwd);
        if (!current()) return false;
        // Written as it will be read, so the daemon never keeps what it would then refuse.
        const models = usableReportedModels(route.agent.modelsFromSelector(values));
        if (models === undefined) return false;
        const next = JSON.stringify(models);
        try {
            if (readFileSync(path, "utf8") === next) return false;
        } catch {
            // Written below.
        }
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const temporary = `${path}.${process.pid}.tmp`;
        await writeFile(temporary, next, { mode: 0o600 });
        // Checked with no wait before the rename starts, so a drop cannot slip in between.
        if (!current()) {
            await rm(temporary, { force: true });
            return false;
        }
        await rename(temporary, path);
        return true;
    });
}
