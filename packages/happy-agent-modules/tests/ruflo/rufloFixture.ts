import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readlink, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentModuleHooks, AgentModuleScope } from "@slopus/happy-agent-base";
import { withAgentDatabase } from "@slopus/happy-agent-base";
import { createRootContext, type Context, type RootContext } from "@steve.kite/stdlib";
import { drizzle } from "drizzle-orm/sqlite-proxy";

import type { DurableFunctionsModule } from "../../sources/durableFunctions/index.js";
import type { ProjectsModule } from "../../sources/projects/index.js";
import { RufloModule } from "../../sources/ruflo/index.js";
import { rufloMigrations } from "../../sources/ruflo/RufloMigrations.js";
import { testConfigRootedAt } from "../support/configModule.js";

/**
 * An installed runtime to run real Ruflo from: the `home` that `installRufloRuntime` built with
 * `npm ci` from the committed lock. Real-process tests are skipped without it.
 */
export const REAL_RUFLO_HOME = process.env.HAPPY_RUFLO_TEST_RUNTIME_HOME;

export interface RufloFixture {
    readonly root: string;
    readonly rufloHome: string;
    readonly ruflo: RufloModule;
    readonly hooks: AgentModuleHooks;
    readonly ctx: Context;
    readonly rootContext: RootContext;
    readonly durable: FakeDurableFunctions;
    readonly queries: { count: number };
    readonly scope: (agentId: string) => AgentModuleScope;
    /** Another module on the same database and Ruflo home: the next daemon life. */
    readonly restart: () => RufloFixtureLife;
    readonly close: () => Promise<void>;
}

export interface RufloFixtureLife {
    readonly ruflo: RufloModule;
    readonly hooks: AgentModuleHooks;
}

export interface RufloFixtureOptions {
    readonly toml?: string;
    /** "fake" lays out an installed-looking runtime that must never be run. */
    readonly runtime?: "none" | "fake" | "real";
    /** The project each agent belongs to; undefined means it belongs to none. */
    readonly projectOf?: (agentId: string) => { id: string; repositoryRef: string } | undefined;
    /** Root of the test's folder; given when a test needs the same home across fixtures. */
    readonly root?: string;
}

/** Durable Functions without the durability: invocations are recorded and run on request. */
export class FakeDurableFunctions {
    readonly invocations: { function: string; operationId?: string }[] = [];
    readonly #executors = new Map<string, (ctx: Context, call: unknown) => Promise<unknown>>();

    register(definition: {
        name: string;
        executor: (ctx: Context, call: unknown) => Promise<unknown>;
    }): void {
        this.#executors.set(definition.name, definition.executor);
    }

    async invoke(
        _ctx: Context,
        input: { function: string; operationId?: string },
    ): Promise<{ callId: string; status: "created" }> {
        this.invocations.push({
            function: input.function,
            ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
        });
        return { callId: "c1", status: "created" };
    }

    async run(ctx: Context, name: string): Promise<void> {
        const executor = this.#executors.get(name);
        if (executor === undefined) throw new Error(`no durable function ${name}`);
        await executor(ctx, { arguments: {} });
    }
}

export async function rufloFixture(options: RufloFixtureOptions = {}): Promise<RufloFixture> {
    const root = options.root ?? (await mkdtemp(join(tmpdir(), "ruflo-module-")));
    const config = await testConfigRootedAt(root, options.toml);
    const rufloHome = config.configuration.paths.rufloHome;
    if (options.runtime === "fake") {
        await mkdir(join(rufloHome, "runtime", "node_modules", "ruflo", "bin"), {
            recursive: true,
        });
        await writeFile(
            join(rufloHome, "runtime", "node_modules", "ruflo", "bin", "ruflo.js"),
            "throw new Error('a fake runtime must never run');\n",
        );
        await mkdir(join(rufloHome, "bin"), { recursive: true });
        if (!existsSync(join(rufloHome, "bin", "node"))) {
            await symlink("/usr/bin/false", join(rufloHome, "bin", "node"));
        }
    }
    if (options.runtime === "real") {
        if (REAL_RUFLO_HOME === undefined)
            throw new Error("HAPPY_RUFLO_TEST_RUNTIME_HOME is unset");
        await mkdir(join(rufloHome, "bin"), { recursive: true });
        if (!existsSync(join(rufloHome, "runtime"))) {
            await symlink(join(REAL_RUFLO_HOME, "runtime"), join(rufloHome, "runtime"));
        }
        if (!existsSync(join(rufloHome, "bin", "node"))) {
            await symlink(
                await readlink(join(REAL_RUFLO_HOME, "bin", "node")),
                join(rufloHome, "bin", "node"),
            );
        }
    }

    const queries = { count: 0 };
    const sqlite = new DatabaseSync(":memory:");
    const database = drizzle(async (query, params, method) => {
        queries.count++;
        const statement = sqlite.prepare(query);
        if (method === "run") {
            statement.run(...params);
            return { rows: [] };
        }
        if (method === "get") {
            const row = statement.get(...params);
            return { rows: row === undefined ? [] : [row] };
        }
        if (method === "values") {
            statement.setReturnArrays(true);
            return { rows: statement.all(...params) };
        }
        return { rows: statement.all(...params) };
    });
    const rootContext = withAgentDatabase(createRootContext(), database) as RootContext;
    const ctx = rootContext.named("ruflo-test");
    for (const [, migrate] of rufloMigrations) await migrate(ctx, database);

    const projects = {
        projectForAgent: async (_ctx: Context, agentId: string) =>
            (options.projectOf ?? (() => ({ id: "p1", repositoryRef: "/repo/one" })))(agentId),
    } as unknown as ProjectsModule;
    const durable = new FakeDurableFunctions();
    const lives: RufloModule[] = [];
    const start = (): RufloFixtureLife => {
        const ruflo = new RufloModule(
            config,
            projects,
            durable as unknown as DurableFunctionsModule,
        );
        lives.push(ruflo);
        const hooks = ruflo.beforeStart(rootContext);
        return { ruflo, hooks };
    };
    const first = start();
    return {
        root,
        rufloHome,
        ruflo: first.ruflo,
        hooks: first.hooks,
        ctx,
        rootContext,
        durable,
        queries,
        scope: (agentId) => ({ agent: { id: agentId } }) as unknown as AgentModuleScope,
        restart: start,
        close: async () => {
            for (const life of lives) await life.close(ctx);
            sqlite.close();
        },
    };
}
