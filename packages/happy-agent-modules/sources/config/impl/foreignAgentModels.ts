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

/** The latest ask per report file; an answer to an older one is dropped. */
const asks = new Map<string, number>();
let nextAsk = 0;

/**
 * Ask the agent which models its signed-in account serves and remember the answer. An agent that
 * reports none, or cannot be asked, keeps what was known, unless `forget` drops it first because
 * the account signed in to another login. Only the newest ask for a route is remembered. True
 * when the remembered answer changed.
 */
export async function refreshForeignAgentModels(
    configuration: HappyAgentConfiguration,
    route: ForeignAgentRoute,
    options: { readonly forget?: boolean } = {},
): Promise<boolean> {
    const agentHome = configuration.paths.agentHome;
    const path = modelsPath(agentHome, route);
    const ask = ++nextAsk;
    asks.set(path, ask);
    let forgot = false;
    if (options.forget === true) {
        try {
            statSync(path);
            await rm(path, { force: true });
            forgot = true;
        } catch {
            // Nothing was remembered.
        }
    }
    const cwd = join(foreignAgentDirectory(agentHome, route), "detached");
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    const values = await acpDiscoverModels(route.agent.connect(foreignAgentStart(route)), cwd);
    if (asks.get(path) !== ask) return forgot;
    // Written as it will be read, so the daemon never keeps what it would then refuse.
    const models = usableReportedModels(route.agent.modelsFromSelector(values));
    if (models === undefined) return forgot;
    const next = JSON.stringify(models);
    try {
        if (readFileSync(path, "utf8") === next) return forgot;
    } catch {
        // Written below.
    }
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.${ask}.tmp`;
    await writeFile(temporary, next, { mode: 0o600 });
    if (asks.get(path) !== ask) {
        await rm(temporary, { force: true });
        return forgot;
    }
    await rename(temporary, path);
    return true;
}
