import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
    foreignAgentRoutes,
    type ForeignAgentRoute,
} from "../../sources/config/impl/createForeignAgentProvider.js";
import {
    foreignAgentModels,
    forgetForeignAgentModels,
    refreshForeignAgentModels,
} from "../../sources/config/impl/foreignAgentModels.js";
import { testConfigRootedAt } from "../support/configModule.js";

const roots: string[] = [];
afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const CONFIG = ["[providers.codex]", "enabled = true", "[harnesses.codex_cli]"].join("\n");

function model(serviceTiers?: readonly string[]) {
    return {
        id: "codex-cli/gpt-6.2-sol",
        name: "Codex · GPT-6.2 Sol",
        effortLevels: ["high"],
        defaultEffort: "high",
        contextWindow: 500_000,
        ...(serviceTiers === undefined ? {} : { serviceTiers }),
    };
}

/** A route whose agent answers once `answer` is called, reporting `models`. */
function scripted(route: ForeignAgentRoute, models: readonly object[]) {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => {
        answer = resolve;
    });
    const scriptedRoute = {
        ...route,
        agent: {
            ...route.agent,
            connect: () => async () => ({
                conn: {
                    newSession: async () => {
                        await answered;
                        return {
                            sessionId: "s",
                            configOptions: [
                                {
                                    id: "model",
                                    name: "Model",
                                    category: "model",
                                    type: "select",
                                    currentValue: "gpt-6.2-sol",
                                    options: [{ value: "gpt-6.2-sol", name: "GPT-6.2 Sol" }],
                                },
                            ],
                        };
                    },
                },
                terminate: () => undefined,
            }),
            modelsFromSelector: () => models,
        },
    } as unknown as ForeignAgentRoute;
    return { route: scriptedRoute, answer };
}

async function setup() {
    const root = await mkdtemp(join(tmpdir(), "foreign-models-"));
    roots.push(root);
    const config = await testConfigRootedAt(root, CONFIG);
    const route = foreignAgentRoutes(config.configuration).find(
        (candidate) => candidate.providerId === "codex",
    )!;
    const tiers = () =>
        foreignAgentModels(config.configuration.paths.agentHome, route).find(
            (candidate) => candidate.id === "codex-cli/gpt-6.2-sol",
        )?.serviceTiers;
    return { config, route, tiers };
}

describe("foreign agent model reports", () => {
    it("keeps the answer of the newest ask when an older one finishes after it", async () => {
        const { config, route, tiers } = await setup();
        const before = scripted(route, [model(["priority"])]);
        const after = scripted(route, [model()]);
        const older = refreshForeignAgentModels(config.configuration, before.route);
        const forgot = forgetForeignAgentModels(config.configuration, after.route);
        const newer = refreshForeignAgentModels(config.configuration, after.route);
        // The new login answers first; the old one's answer arrives afterwards.
        after.answer();
        before.answer();
        await Promise.all([older, forgot, newer]);
        expect(tiers()).toBeUndefined();
    });

    it("drops the previous login's report at once, even while an older ask is still running", async () => {
        const { config, route, tiers } = await setup();
        const first = scripted(route, [model(["priority"])]);
        first.answer();
        await refreshForeignAgentModels(config.configuration, first.route);
        expect(tiers()).toEqual(["priority"]);

        const slow = scripted(route, [model(["priority"])]);
        const older = refreshForeignAgentModels(config.configuration, slow.route);
        expect(await forgetForeignAgentModels(config.configuration, route)).toBe(true);
        expect(tiers()).toBeUndefined();
        slow.answer();
        await older;
        expect(tiers()).toBeUndefined();
    });

    it("forgets the previous login's report when the new login reports nothing usable", async () => {
        const { config, route, tiers } = await setup();
        const first = scripted(route, [model(["priority"])]);
        first.answer();
        await refreshForeignAgentModels(config.configuration, first.route);
        expect(tiers()).toEqual(["priority"]);

        expect(await forgetForeignAgentModels(config.configuration, route)).toBe(true);
        const empty = scripted(route, []);
        empty.answer();
        expect(await refreshForeignAgentModels(config.configuration, empty.route)).toBe(false);
        expect(tiers()).toBeUndefined();
        expect(await forgetForeignAgentModels(config.configuration, route)).toBe(false);
    });
});
