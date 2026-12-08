import { existsSync } from "node:fs";
import {
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    rename,
    rm,
    symlink,
    unlink,
    writeFile,
} from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";

import { execFileHidden } from "../../utils/hiddenChildProcess.js";
import { RUFLO_CLI_INTEGRITY, RUFLO_INTEGRITY, RUFLO_VERSION } from "../Ruflo.js";
import type { RufloPaths } from "./rufloPaths.js";

/** `npm ci` downloads a few hundred packages; it is given generous but finite time. */
const INSTALL_TIMEOUT_MS = 15 * 60_000;

/** The `node` and `npm` that build and run the runtime. Ruflo never runs on Bun. */
export interface RufloToolchain {
    readonly node: string;
    readonly npm: string;
}

/** Find `node` and `npm` on the daemon's search path, or say that Ruflo cannot be installed. */
export function resolveRufloToolchain(searchPath: string = process.env.PATH ?? ""): RufloToolchain {
    const find = (name: string): string | undefined =>
        searchPath
            .split(delimiter)
            .filter((directory) => directory !== "")
            .map((directory) => join(directory, name))
            .find((candidate) => existsSync(candidate));
    const node = find("node");
    const npm =
        node !== undefined && existsSync(join(dirname(node), "npm"))
            ? join(dirname(node), "npm")
            : find("npm");
    if (node === undefined || npm === undefined) {
        throw new Error("Ruflo needs Node.js and npm on this computer's search path.");
    }
    return { node, npm };
}

/**
 * The committed manifest and lock, checked before `npm ci` is trusted with them: both Ruflo
 * packages must be pinned at the reviewed version and integrity, or nothing is installed.
 */
export async function rufloRuntimeManifest(): Promise<{ packageJson: string; lock: string }> {
    // Imported, not read from beside this file, so every build of the daemon carries both; and
    // imported only here, so a daemon that never installs Ruflo never parses them.
    const [packageJson, lock] = await Promise.all([
        import("../runtime/package.json", { with: { type: "json" } }),
        import("../runtime/package-lock.json", { with: { type: "json" } }),
    ]);
    const packages = (
        lock.default as {
            packages?: Record<string, { version?: string; integrity?: string }>;
        }
    ).packages;
    const ruflo = packages?.["node_modules/ruflo"];
    const cli = packages?.["node_modules/@claude-flow/cli"];
    if (
        ruflo?.version !== RUFLO_VERSION ||
        ruflo.integrity !== RUFLO_INTEGRITY ||
        cli?.version !== RUFLO_VERSION ||
        cli.integrity !== RUFLO_CLI_INTEGRITY
    ) {
        throw new Error(`The Ruflo lock does not pin the reviewed Ruflo ${RUFLO_VERSION}.`);
    }
    return {
        packageJson: `${JSON.stringify(packageJson.default, null, 4)}\n`,
        lock: `${JSON.stringify(lock.default, null, 4)}\n`,
    };
}

/**
 * Build the pinned runtime with `npm ci` beside the current one and swap it in only when it is
 * complete and both packages report the pinned version. Lifecycle scripts never run, optional
 * native add-ons are left out, and npm's cache and home stay inside Ruflo's own directory.
 */
export async function installRufloRuntime(
    paths: RufloPaths,
    toolchain: RufloToolchain,
): Promise<void> {
    const manifest = await rufloRuntimeManifest();
    await mkdir(paths.home, { recursive: true, mode: 0o700 });
    await mkdir(paths.npmCache, { recursive: true, mode: 0o700 });
    await mkdir(paths.installHome, { recursive: true, mode: 0o700 });
    // What an install that died halfway left behind.
    for (const name of await readdir(paths.home)) {
        if (name.startsWith("runtime-staging-")) {
            await rm(join(paths.home, name), { force: true, recursive: true });
        }
    }
    const staging = await mkdtemp(join(paths.home, "runtime-staging-"));
    try {
        await writeFile(join(staging, "package.json"), manifest.packageJson, { mode: 0o600 });
        await writeFile(join(staging, "package-lock.json"), manifest.lock, { mode: 0o600 });
        await new Promise<void>((resolve, reject) => {
            execFileHidden(
                toolchain.npm,
                ["ci", "--ignore-scripts", "--omit=optional", "--no-audit", "--no-fund"],
                {
                    cwd: staging,
                    env: {
                        HOME: paths.installHome,
                        PATH: [dirname(toolchain.node), "/usr/bin", "/bin"].join(delimiter),
                        npm_config_cache: paths.npmCache,
                        npm_config_userconfig: join(paths.installHome, ".npmrc"),
                        npm_config_update_notifier: "false",
                        ...proxyEnvironment(),
                    },
                    maxBuffer: 16 * 1024 * 1024,
                    timeout: INSTALL_TIMEOUT_MS,
                },
                (error, _stdout, stderr) =>
                    error === null
                        ? resolve()
                        : reject(
                              new Error(
                                  `npm ci failed: ${String(stderr).trim().slice(-2_000) || error.message}`,
                              ),
                          ),
            );
        });
        for (const name of ["ruflo", "@claude-flow/cli"]) {
            const installed = JSON.parse(
                await readFile(join(staging, "node_modules", name, "package.json"), "utf8"),
            ) as { version?: string };
            if (installed.version !== RUFLO_VERSION) {
                throw new Error(`npm ci installed ${name} ${String(installed.version)}.`);
            }
        }
        const previous = `${paths.runtime}.previous`;
        await rm(previous, { force: true, recursive: true });
        const hadRuntime = existsSync(paths.runtime);
        if (hadRuntime) await rename(paths.runtime, previous);
        try {
            await rename(staging, paths.runtime);
        } catch (error) {
            // Never leave the computer with less than it had: the old runtime goes back.
            if (hadRuntime) await rename(previous, paths.runtime);
            throw error;
        }
        await rm(previous, { force: true, recursive: true });
        await mkdir(paths.bin, { recursive: true, mode: 0o700 });
        await unlink(paths.node).catch(() => undefined);
        await symlink(toolchain.node, paths.node);
    } finally {
        await rm(staging, { force: true, recursive: true });
    }
}

/** Only the proxy settings npm needs to reach the registry pass through; nothing else does. */
function proxyEnvironment(): Record<string, string> {
    const result: Record<string, string> = {};
    for (const key of [
        "HTTPS_PROXY",
        "HTTP_PROXY",
        "NO_PROXY",
        "https_proxy",
        "http_proxy",
        "no_proxy",
    ]) {
        const value = process.env[key];
        if (value !== undefined && value !== "") result[key] = value;
    }
    return result;
}
