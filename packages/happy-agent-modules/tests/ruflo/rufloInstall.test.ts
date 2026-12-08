import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { RUFLO_CLI_INTEGRITY, RUFLO_INTEGRITY, RUFLO_VERSION } from "../../sources/ruflo/index.js";
import {
    resolveRufloToolchain,
    rufloRuntimeManifest,
} from "../../sources/ruflo/impl/rufloInstall.js";

const RUNTIME = join(import.meta.dirname, "..", "..", "sources", "ruflo", "runtime");

describe("the pinned Ruflo runtime", () => {
    it("is ruflo 3.82.0 and its engine, at the reviewed integrity, resolved only from the registry", async () => {
        const manifest = await rufloRuntimeManifest();
        const lock = JSON.parse(manifest.lock) as {
            packages: Record<string, { version?: string; integrity?: string; resolved?: string }>;
        };
        expect(JSON.parse(manifest.packageJson)).toMatchObject({
            private: true,
            dependencies: { ruflo: RUFLO_VERSION },
        });
        expect(lock.packages["node_modules/ruflo"]).toMatchObject({
            version: "3.82.0",
            integrity: RUFLO_INTEGRITY,
        });
        expect(lock.packages["node_modules/@claude-flow/cli"]).toMatchObject({
            version: "3.82.0",
            integrity: RUFLO_CLI_INTEGRITY,
        });
        const resolved = Object.entries(lock.packages)
            .filter(([name]) => name !== "")
            .map(([, entry]) => entry.resolved)
            .filter((url) => url !== undefined);
        expect(resolved.length).toBeGreaterThan(700);
        expect(resolved.filter((url) => !url.startsWith("https://registry.npmjs.org/"))).toEqual(
            [],
        );
    });

    it("is the exact lock npm produced for the reviewed release", async () => {
        const bytes = await readFile(join(RUNTIME, "package-lock.json"));
        expect(createHash("sha256").update(bytes).digest("hex")).toBe(
            "fc39d27d5d6d5b534a7e84981f6e2db91d6b112900bd71fd82a88c537eb06ef8",
        );
    });

    it("needs Node.js and npm and says so when they are missing", () => {
        expect(() => resolveRufloToolchain("/nonexistent")).toThrow(
            "Ruflo needs Node.js and npm on this computer's search path.",
        );
    });
});
