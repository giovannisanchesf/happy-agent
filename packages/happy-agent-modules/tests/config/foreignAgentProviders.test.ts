import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { AcpProvider } from "@slopus/happy-providers";
import { createRootContext } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
    foreignAgentRoutes,
    foreignAgentStart,
} from "../../sources/config/impl/createForeignAgentProvider.js";
import { parseHappyAgentConfigToml } from "../../sources/config/ConfigModule.js";
import { parseAntigravityUsage } from "../../sources/config/impl/harnessUsage.js";
import { testConfigRootedAt } from "../support/configModule.js";

const roots: string[] = [];
afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function root(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "harnesses-"));
    roots.push(directory);
    return directory;
}

async function report(directory: string, models: readonly object[]) {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "models.json"), JSON.stringify(models));
}

function reported(id: string, name: string) {
    return {
        id,
        name,
        effortLevels: ["low", "high"],
        defaultEffort: "high",
        contextWindow: 400_000,
    };
}

const ACCOUNTS = [
    "[providers.claude]",
    "enabled = true",
    "[providers.claude_alex_acme]",
    'type = "claude"',
    'name = "alex acme"',
    'oauth_token = "token-for-test"',
    "enabled = true",
    "[providers.codex]",
    "enabled = true",
    "[providers.codex_alex_personal]",
    'type = "codex"',
    'auth_file = "/Users/alex/.codex-personal/auth.json"',
    "enabled = true",
];

describe("harnesses", () => {
    it("offers current Codex CLI generations first while honoring an explicit include order", async () => {
        for (const include of [undefined, ["codex-cli/gpt-6-sol", "codex-cli/gpt-6.1-terra"]]) {
            const config = await testConfigRootedAt(
                await root(),
                [
                    ...ACCOUNTS,
                    "[harnesses.codex_cli]",
                    ...(include === undefined
                        ? []
                        : [`include_models = ${JSON.stringify(include)}`]),
                ].join("\n"),
            );
            await report(
                join(config.configuration.paths.agentHome, "foreign-agents", "codex_cli", "codex"),
                [
                    reported("codex-cli/gpt-6-sol", "GPT-6 Sol"),
                    reported("codex-cli/future-model", "Future model"),
                    reported("codex-cli/gpt-5.6-sol", "GPT-5.6 Sol"),
                    reported("codex-cli/gpt-6.1-terra", "GPT-6.1 Terra"),
                    reported("codex-cli/gpt-5.6-terra", "GPT-5.6 Terra"),
                    reported("codex-cli/gpt-6.1-sol", "GPT-6.1 Sol"),
                    reported("codex-cli/gpt-7-luna", "GPT-7 Luna"),
                ],
            );
            expect(
                config.offeredModels
                    .filter(
                        (model) =>
                            model.providerId === "codex" && model.id.startsWith("codex-cli/"),
                    )
                    .map((model) => model.id),
            ).toEqual(
                include ?? [
                    "codex-cli/gpt-7-luna",
                    "codex-cli/gpt-6.1-terra",
                    "codex-cli/gpt-6.1-sol",
                    "codex-cli/gpt-6-sol",
                    "codex-cli/future-model",
                ],
            );
        }
    });

    it("offers Fast on a Codex CLI model only when Codex reported it", async () => {
        const config = await testConfigRootedAt(
            await root(),
            [...ACCOUNTS, "[harnesses.codex_cli]"].join("\n"),
        );
        await report(
            join(config.configuration.paths.agentHome, "foreign-agents", "codex_cli", "codex"),
            [
                { ...reported("codex-cli/gpt-6.2-sol", "GPT-6.2 Sol"), serviceTiers: ["priority"] },
                reported("codex-cli/gpt-6-luna", "GPT-6 Luna"),
            ],
        );
        const menus = Object.fromEntries(
            config.catalog
                .filter((model) => model.providerId === "codex")
                .map((model) => [model.id, model.serviceTierOptions]),
        );
        expect(menus["codex-cli/gpt-6.2-sol"]).toEqual([
            { id: null, label: "Regular" },
            { id: "priority", label: "Fast" },
        ]);
        expect(menus["codex-cli/gpt-6-luna"]).toEqual([{ id: null, label: "Regular" }]);
        expect(
            config.offeredModels.find(
                (model) => model.providerId === "codex" && model.id === "codex-cli/gpt-6.2-sol",
            )?.serviceTiers,
        ).toEqual(["priority"]);
    });

    it("leaves out a reported speed Happy cannot show, and a malformed report, instead of failing the catalog", async () => {
        const config = await testConfigRootedAt(
            await root(),
            [...ACCOUNTS, "[harnesses.codex_cli]"].join("\n"),
        );
        const directory = join(
            config.configuration.paths.agentHome,
            "foreign-agents",
            "codex_cli",
            "codex",
        );
        const menu = (id: string) =>
            config.catalog.find((model) => model.providerId === "codex" && model.id === id)
                ?.serviceTierOptions;
        await report(directory, [
            {
                ...reported("codex-cli/gpt-6.2-sol", "GPT-6.2 Sol"),
                serviceTiers: ["flex", "priority"],
            },
            reported("codex-cli/gpt-7-luna", "GPT-7 Luna"),
        ]);
        expect(menu("codex-cli/gpt-6.2-sol")).toEqual([
            { id: null, label: "Regular" },
            { id: "priority", label: "Fast" },
        ]);
        expect(menu("codex-cli/gpt-7-luna")).toEqual([{ id: null, label: "Regular" }]);
        // Not what the daemon writes: the models assumed before Codex answered stand, without speeds.
        await report(directory, [
            { ...reported("codex-cli/gpt-7-luna", "GPT-7 Luna"), serviceTiers: "priority" },
        ]);
        expect(menu("codex-cli/gpt-7-luna")).toBeUndefined();
        expect(menu("codex-cli/gpt-6.2-sol")).toEqual([{ id: null, label: "Regular" }]);
    });

    it("keeps every usable model of a large report and leaves out only a malformed entry", async () => {
        const config = await testConfigRootedAt(
            await root(),
            [...ACCOUNTS, "[harnesses.codex_cli]"].join("\n"),
        );
        const many = Array.from({ length: 1_100 }, (_, index) =>
            reported(`codex-cli/model-${index}`, `Model ${index}`),
        );
        await report(
            join(config.configuration.paths.agentHome, "foreign-agents", "codex_cli", "codex"),
            [
                ...many,
                reported("codex-cli/unnamed", ""),
                { ...reported("codex-cli/broken", "Broken"), effortLevels: ["warp"] },
            ],
        );
        const offered = config.offeredModels.filter(
            (model) => model.providerId === "codex" && model.id.startsWith("codex-cli/"),
        );
        expect(offered).toHaveLength(1_101);
        expect(offered.find((model) => model.id === "codex-cli/unnamed")?.name).toBe(
            "codex-cli/unnamed",
        );
        expect(offered.some((model) => model.id === "codex-cli/broken")).toBe(false);
    });

    it("tells clients when Codex CLI reports models whose speeds the catalog did not show", async () => {
        const server = fileURLToPath(
            new URL("./fixtures/codexAppServerWithFast.mjs", import.meta.url),
        );
        const config = await testConfigRootedAt(
            await root(),
            [
                ...ACCOUNTS,
                "[harnesses.codex_cli]",
                `command = ${JSON.stringify(process.execPath)}`,
                `args = [${JSON.stringify(server)}]`,
            ].join("\n"),
        );
        vi.spyOn(config, "refreshProviderCredentials").mockResolvedValue();
        vi.spyOn(config, "refreshProviderServiceTiers").mockResolvedValue();
        const sol = () =>
            config.catalog.find(
                (model) => model.providerId === "codex" && model.id === "codex-cli/gpt-6.2-sol",
            )?.serviceTierOptions;
        expect(sol()).toEqual([{ id: null, label: "Regular" }]);
        const changed = vi.fn();
        const unsubscribe = config.onProviderServiceTiersChanged(changed);
        try {
            await config
                .beforeStart()
                .afterStart?.(createRootContext().named("foreign-models-test"), {} as never);
            // Both Codex accounts report on their own; wait for the one this checks.
            await vi.waitFor(
                () => {
                    expect(changed).toHaveBeenCalled();
                    expect(sol()).toEqual([
                        { id: null, label: "Regular" },
                        { id: "priority", label: "Fast" },
                    ]);
                },
                { timeout: 10_000 },
            );
        } finally {
            unsubscribe();
            config.closeProviders();
        }
    }, 30_000);

    it("asks Codex CLI for its models again when its account is turned on after startup", async () => {
        const server = fileURLToPath(
            new URL("./fixtures/codexAppServerWithFast.mjs", import.meta.url),
        );
        const config = await testConfigRootedAt(
            await root(),
            [
                ...ACCOUNTS,
                "[harnesses.codex_cli]",
                `command = ${JSON.stringify(process.execPath)}`,
                `args = [${JSON.stringify(server)}]`,
            ].join("\n"),
        );
        vi.spyOn(config, "refreshProviderCredentials").mockResolvedValue();
        vi.spyOn(config, "refreshProviderServiceTiers").mockResolvedValue();
        const sol = () =>
            config.catalog.find(
                (model) => model.providerId === "codex" && model.id === "codex-cli/gpt-6.2-sol",
            )?.serviceTierOptions;
        config.setProviderEnabled("codex", false);
        try {
            await config
                .beforeStart()
                .afterStart?.(createRootContext().named("foreign-models-test"), {} as never);
            config.setProviderEnabled("codex", true);
            await vi.waitFor(
                () =>
                    expect(sol()).toEqual([
                        { id: null, label: "Regular" },
                        { id: "priority", label: "Fast" },
                    ]),
                { timeout: 10_000 },
            );
        } finally {
            config.closeProviders();
        }
    }, 30_000);

    it("drops the previous login's speeds when the account signs in again, even while it is off", async () => {
        const config = await testConfigRootedAt(
            await root(),
            [...ACCOUNTS, "[harnesses.codex_cli]"].join("\n"),
        );
        await report(
            join(config.configuration.paths.agentHome, "foreign-agents", "codex_cli", "codex"),
            [{ ...reported("codex-cli/gpt-6.2-sol", "GPT-6.2 Sol"), serviceTiers: ["priority"] }],
        );
        vi.spyOn(config, "refreshProviderCredentials").mockResolvedValue();
        vi.spyOn(config, "refreshProviderServiceTiers").mockResolvedValue();
        const sol = () =>
            config.catalog.find(
                (model) => model.providerId === "codex" && model.id === "codex-cli/gpt-6.2-sol",
            )?.serviceTierOptions;
        expect(sol()).toEqual([
            { id: null, label: "Regular" },
            { id: "priority", label: "Fast" },
        ]);
        config.setProviderEnabled("codex", false);
        const ctx = createRootContext().named("foreign-models-test");
        const changed = vi.fn();
        const unsubscribe = config.onProviderServiceTiersChanged(changed);
        try {
            await config.beforeStart().afterStart?.(ctx, {} as never);
            await config.adoptProviderSignIn(
                ctx,
                "codex",
                config.providerSignInDirectory("codex", "attempt2"),
            );
            await vi.waitFor(() => {
                expect(changed).toHaveBeenCalled();
                expect(sol()).toEqual([{ id: null, label: "Regular" }]);
            });
        } finally {
            unsubscribe();
            config.closeProviders();
        }
    });

    it("leaves out a reported model whose default effort it does not offer", async () => {
        const config = await testConfigRootedAt(
            await root(),
            [...ACCOUNTS, "[harnesses.codex_cli]"].join("\n"),
        );
        await report(
            join(config.configuration.paths.agentHome, "foreign-agents", "codex_cli", "codex"),
            [
                reported("codex-cli/gpt-7-luna", "GPT-7 Luna"),
                { ...reported("codex-cli/odd", "Odd"), defaultEffort: "max" },
            ],
        );
        const offered = config.offeredModels
            .filter((model) => model.providerId === "codex" && model.id.startsWith("codex-cli/"))
            .map((model) => model.id);
        expect(offered).toContain("codex-cli/gpt-7-luna");
        expect(offered).not.toContain("codex-cli/odd");
    });

    it("runs Claude Code and Codex CLI on the accounts they accept, beside Happy's own models", async () => {
        const config = await testConfigRootedAt(
            await root(),
            [
                ...ACCOUNTS,
                "[harnesses.claude_code]",
                'providers = ["claude_alex_acme"]',
                "[harnesses.codex_cli]",
            ].join("\n"),
        );
        const routes = config.offeredModels.map((model) => `${model.providerId}:${model.id}`);
        // Happy's loop still runs on every provider.
        expect(routes).toContain("claude:anthropic/opus-5-5");
        expect(routes).toContain("claude_alex_acme:anthropic/opus-5-5");
        // Claude Code runs only on the account it lists; Codex CLI on every codex account.
        expect(routes).toContain("claude_alex_acme:claude-code/opus");
        expect(routes).not.toContain("claude:claude-code/opus");
        expect(routes).toContain("codex:codex-cli/gpt-6.1-sol");
        expect(routes).toContain("codex_alex_personal:codex-cli/gpt-6.1-sol");

        const claude = await config.resolveProviderUnchecked(
            "claude_alex_acme",
            "claude-code/opus",
        );
        expect(claude).toBeInstanceOf(AcpProvider);
        expect((claude as AcpProvider).options.stateDirectory).toContain(
            join("foreign-agents", "claude_code", "claude_alex_acme"),
        );
        const native = await config.resolveProviderUnchecked(
            "claude_alex_acme",
            "anthropic/opus-5-5",
        );
        expect(native).not.toBeInstanceOf(AcpProvider);

        const all = foreignAgentRoutes(config.configuration);
        const route = (harness: string, provider: string) =>
            all.find((r) => r.harnessId === harness && r.providerId === provider)!;
        expect(foreignAgentStart(route("claude_code", "claude_alex_acme")).env).toMatchObject({
            CLAUDE_CODE_OAUTH_TOKEN: "token-for-test",
        });
        expect(foreignAgentStart(route("codex_cli", "codex_alex_personal")).env).toMatchObject({
            CODEX_HOME: "/Users/alex/.codex-personal",
        });
        expect(foreignAgentStart(route("codex_cli", "codex")).env).toEqual({});
    });

    it("offers agents with their own login as accounts named after their harness", async () => {
        const config = await testConfigRootedAt(
            await root(),
            [
                "[harnesses.antigravity]",
                "[harnesses.opencode]",
                "[harnesses.goose]",
                'type = "acp"',
                'name = "Goose"',
                'command = "goose"',
                'args = ["acp"]',
                'env = { GOOSE_PROVIDER = "openai" }',
            ].join("\n"),
        );
        expect(config.providerType("antigravity")).toBe("antigravity");
        expect(config.providerName("antigravity")).toBe("Antigravity");
        expect(config.providerName("opencode")).toBe("OpenCode");
        expect(config.providerName("goose")).toBe("Goose");
        const routes = config.offeredModels.map((model) => `${model.providerId}:${model.id}`);
        expect(routes).toContain("antigravity:antigravity/gemini-3.8-flash");
        // Agents without a built-in list offer nothing until they have reported their models.
        expect(routes.some((route) => route.startsWith("opencode:"))).toBe(false);
        expect(routes.some((route) => route.startsWith("goose:"))).toBe(false);
        const goose = foreignAgentRoutes(config.configuration).find(
            (r) => r.harnessId === "goose",
        )!;
        expect(foreignAgentStart(goose)).toEqual({
            command: "goose",
            args: ["acp"],
            env: { GOOSE_PROVIDER: "openai" },
        });
    });

    it("offers the models an agent reports, picked and ordered by its harness", async () => {
        const config = await testConfigRootedAt(
            await root(),
            [
                "[harnesses.goose]",
                'type = "acp"',
                'command = "goose"',
                'include_models = ["acp/goose/c", "acp/goose/a", "acp/goose/not-served"]',
                'exclude_models = ["acp/goose/a"]',
                ...ACCOUNTS,
                "[harnesses.claude_code]",
                'include_models = ["claude-code/sonnet"]',
            ].join("\n"),
        );
        const home = config.configuration.paths.agentHome;
        await report(join(home, "foreign-agents", "goose"), [
            reported("acp/goose/a", "A"),
            reported("acp/goose/b", "B"),
            reported("acp/goose/c", "C"),
        ]);
        await report(join(home, "foreign-agents", "claude_code", "claude"), [
            reported("claude-code/opus", "Opus"),
            reported("claude-code/sonnet", "Sonnet"),
        ]);
        const offered = (provider: string) =>
            config.offeredModels
                .filter((model) => model.providerId === provider)
                .map((model) => model.id);
        expect(offered("goose")).toEqual(["acp/goose/c"]);
        expect(offered("claude").filter((id) => id.startsWith("claude-code/"))).toEqual([
            "claude-code/sonnet",
        ]);
        expect(config.isProviderEnabled("goose")).toBe(true);
        expect(config.modelContext("goose", "acp/goose/c")).toEqual({
            contextWindow: 400_000,
            autoCompactWindow: 400_000,
        });
    });

    it("lets Happy's own loop run only on the providers it lists", async () => {
        const config = await testConfigRootedAt(
            await root(),
            [
                ...ACCOUNTS,
                "[harnesses.happy]",
                'providers = ["claude"]',
                "[harnesses.claude_code]",
            ].join("\n"),
        );
        const routes = config.offeredModels.map((model) => `${model.providerId}:${model.id}`);
        expect(routes).toContain("claude:anthropic/opus-5-5");
        expect(routes).not.toContain("claude_alex_acme:anthropic/opus-5-5");
        expect(routes).toContain("claude_alex_acme:claude-code/opus");
    });

    it.each([
        [["[harnesses.goose]", 'type = "acp"'], "must set command"],
        [["[harnesses.mystery]"], "must set type"],
        [["[harnesses.cc]", 'type = "claude-code"'], "[harnesses.claude_code]"],
        [["[harnesses.claude_code]", 'providers = ["codex"]', "[providers.codex]"], "runs on"],
        [["[harnesses.claude_code]", 'providers = ["nobody"]'], "unknown provider"],
        [
            ["[harnesses.claude_code]", 'providers = "claude"'],
            "harnesses.claude_code has an invalid",
        ],
        [["[providers.goose]", 'type = "acp"', 'command = "goose"'], "[harnesses.goose]"],
        [
            [
                "[providers.antigravity]",
                'type = "smart"',
                'providers = ["claude"]',
                "[harnesses.antigravity]",
            ],
            "same ID",
        ],
    ])("refuses %j", async (lines, message) => {
        await expect(testConfigRootedAt(await root(), lines.join("\n"))).rejects.toThrow(message);
    });

    it("reports a harness setting it does not know instead of refusing the file", () => {
        const parsed = parseHappyAgentConfigToml(
            [
                "[harnesses.happy]",
                'subagent_harnesses = ["antigravity"]',
                "[harnesses.antigravity]",
                "enabled = true",
            ].join("\n"),
        );
        expect(parsed.unknownSettings).toEqual(["harnesses.happy.subagent_harnesses"]);
        expect(parsed.values.harnesses).toEqual({ happy: {}, antigravity: { enabled: true } });
    });

    it("names each model's harness", async () => {
        const config = await testConfigRootedAt(
            await root(),
            [...ACCOUNTS, "[harnesses.claude_code]", "[harnesses.codex_cli]"].join("\n"),
        );
        expect(config.harnessOf("claude", "claude-code/opus")).toBe("claude_code");
        expect(config.harnessOf("claude", "anthropic/opus-5-5")).toBe("happy");
        expect(config.harnessName("codex_cli")).toBe("Codex CLI");
    });

    it("reads Antigravity's quota windows from its usage report", () => {
        expect(
            parseAntigravityUsage(
                [
                    "Model Family\tWindow\tRemaining\tResets",
                    "Gemini Models\tWeekly Limit Remaining\t95%\t2026-10-27T00:00:00Z",
                    "Argon\tWeekly Limit Remaining\t0\tsoon",
                    "noise without tabs",
                ].join("\n"),
            ),
        ).toEqual([
            {
                scope: "Gemini Models",
                window: "Weekly Limit Remaining",
                remainingPercent: 95,
                resetsAt: "2026-10-27T00:00:00Z",
            },
            {
                scope: "Argon",
                window: "Weekly Limit Remaining",
                remainingPercent: 0,
                resetsAt: null,
            },
        ]);
    });
});
