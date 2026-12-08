import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createRootContext } from "@steve.kite/stdlib";
import { describe, expect, it } from "vitest";

import {
    ConfigModule,
    loadHappyAgentConfiguration,
    parseHappyAgentConfigToml,
} from "../../sources/config/index.js";

const CONFIG_DIR = process.platform === "darwin" ? "Happy/Config" : "happy/config";

async function machineConfig(toml: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "ruflo-config-"));
    await mkdir(join(root, CONFIG_DIR), { recursive: true });
    await writeFile(join(root, CONFIG_DIR, "happy.toml"), toml);
    return root;
}

describe("[feature.ruflo]", () => {
    it("is off by default with conservative limits and no eligible project", async () => {
        const root = await mkdtemp(join(tmpdir(), "ruflo-config-default-"));
        const configuration = await loadHappyAgentConfiguration(join(root, ".happy"));
        expect(configuration.values.feature.ruflo).toEqual({
            enabled: false,
            maxAgents: 4,
            maxOperationsPerHour: 120,
            projects: [],
        });
        expect(configuration.paths.rufloHome).toBe(join(root, ".happy", "agent", "ruflo"));
    });

    it("is read from this machine's configuration", async () => {
        const root = await machineConfig(
            [
                "[feature.ruflo]",
                "enabled = true",
                "max_agents = 2",
                "max_operations_per_hour = 30",
                'projects = ["/repo/one", "prj1"]',
                "unknown = 1",
            ].join("\n"),
        );
        const configuration = await loadHappyAgentConfiguration(join(root, ".happy"));
        expect(configuration.values.feature.ruflo).toEqual({
            enabled: true,
            maxAgents: 2,
            maxOperationsPerHour: 30,
            projects: ["/repo/one", "prj1"],
        });
        expect(configuration.provenance["feature.ruflo.enabled"]).toBe("global");
        expect(configuration.provenance["feature.ruflo.projects"]).toBe("global");
        expect(configuration.sources.global.unknownSettings).toEqual(["feature.ruflo.unknown"]);
    });

    it("cannot be turned on or widened by a repository", async () => {
        const root = await mkdtemp(join(tmpdir(), "ruflo-config-project-"));
        const previous = process.cwd();
        await writeFile(
            join(root, "happy.toml"),
            '[feature.ruflo]\nenabled = true\nmax_agents = 64\nprojects = ["/"]\n',
        );
        process.chdir(root);
        try {
            const configuration = await loadHappyAgentConfiguration(join(root, ".happy"));
            expect(configuration.values.feature.ruflo.enabled).toBe(false);
            expect(configuration.values.feature.ruflo.maxAgents).toBe(4);
            expect(configuration.values.feature.ruflo.projects).toEqual([]);
            expect(configuration.provenance["feature.ruflo.enabled"]).toBeUndefined();
        } finally {
            process.chdir(previous);
        }
    });

    it("rejects limits outside their range instead of running unbounded", async () => {
        const root = await machineConfig("[feature.ruflo]\nmax_agents = 0\n");
        await expect(loadHappyAgentConfiguration(join(root, ".happy"))).rejects.toThrow();
    });

    it("persists the live switch in runtime.toml and outranks the machine file", async () => {
        const root = await machineConfig("[feature.ruflo]\nenabled = true\nmax_agents = 3\n");
        const config = await ConfigModule.load(join(root, ".happy"));
        expect(config.rufloSettings.enabled).toBe(true);

        await config.updateRuntimeRufloEnabled(createRootContext(), false);

        expect(config.rufloSettings).toMatchObject({ enabled: false, maxAgents: 3 });
        const source = await readFile(config.configuration.paths.runtimeConfigPath, "utf8");
        expect(parseHappyAgentConfigToml(source).values.feature?.ruflo).toEqual({ enabled: false });
        const reloaded = await ConfigModule.load(join(root, ".happy"));
        expect(reloaded.rufloSettings).toMatchObject({ enabled: false, maxAgents: 3 });
    });
});
