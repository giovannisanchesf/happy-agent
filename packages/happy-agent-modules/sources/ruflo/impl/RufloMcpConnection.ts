import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { spawnHidden } from "../../utils/hiddenChildProcess.js";
import { RUFLO_ALLOWED_TOOLS, type RufloAllowedTool } from "../Ruflo.js";
import { rufloEnvironment, rufloForbiddenCommands } from "./rufloEnvironment.js";
import type { RufloConversationPaths, RufloPaths } from "./rufloPaths.js";

/** Longest JSON-RPC line acted on; a longer one is read, then dropped unparsed. */
const MAX_LINE_BYTES = 4 * 1024 * 1024;
/** How much of Ruflo's standard error is kept for a failure message. */
const STDERR_TAIL_BYTES = 4 * 1024;

/** How a Ruflo server process ended, and whether the supervisor had asked it to. */
export interface RufloMcpExit {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly requested: boolean;
}

/** A tool call that Ruflo answered with an error, or did not answer in time. */
export class RufloToolError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "RufloToolError";
    }
}

/**
 * One conversation's Ruflo MCP server over standard input and output. The supervisor is its only
 * client: nothing else holds the pipe, so the allow-list below is the whole of what Ruflo can be
 * asked to do. The server leads its own process group, so it can be stopped with every process
 * it starts and never shares a signal with the daemon or a session.
 */
export class RufloMcpConnection {
    readonly pid: number;
    readonly exited: Promise<RufloMcpExit>;
    readonly #child: ChildProcessWithoutNullStreams;
    readonly #pending = new Map<
        number,
        { resolve: (message: JsonRpcMessage) => void; reject: (error: Error) => void }
    >();
    #nextId = 0;
    #exit: RufloMcpExit | undefined;
    #requested = false;
    #stderr = "";

    private constructor(child: ChildProcessWithoutNullStreams) {
        if (child.pid === undefined) throw new Error("Ruflo did not start.");
        this.pid = child.pid;
        this.#child = child;
        child.stdin.on("error", () => {
            // A write after the server is gone fails its call below, not the daemon.
        });
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => {
            this.#stderr = (this.#stderr + chunk).slice(-STDERR_TAIL_BYTES);
        });
        createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
            if (Buffer.byteLength(line) > MAX_LINE_BYTES) return;
            let message: JsonRpcMessage;
            try {
                message = JSON.parse(line) as JsonRpcMessage;
            } catch {
                return;
            }
            if (typeof message.id !== "number") return;
            const pending = this.#pending.get(message.id);
            if (pending === undefined) return;
            this.#pending.delete(message.id);
            pending.resolve(message);
        });
        this.exited = new Promise((resolve) => {
            child.once("exit", (code, signal) => {
                this.#exit = { code, signal, requested: this.#requested };
                const failure = new RufloToolError(
                    `Ruflo stopped (${signal ?? `exit ${String(code)}`}).`,
                );
                for (const pending of this.#pending.values()) pending.reject(failure);
                this.#pending.clear();
                resolve(this.#exit);
            });
        });
    }

    /**
     * Start the server for one conversation, without talking to it yet: the caller records the
     * process before anything else can go wrong. The project directory is created with Ruflo's
     * own project marker, so Ruflo anchors there and never walks up into a directory of the
     * person's, and with a project-level autostart opt-out as a second guard beside the
     * environment's.
     */
    static async spawn(
        paths: RufloPaths,
        conversation: RufloConversationPaths,
    ): Promise<RufloMcpConnection> {
        const env = rufloEnvironment(paths, conversation);
        const forbidden = rufloForbiddenCommands(env.PATH ?? "");
        if (forbidden.length > 0) {
            throw new Error(`Ruflo's search path would reach ${forbidden.join(", ")}.`);
        }
        for (const directory of [
            conversation.home,
            conversation.configHome,
            conversation.dataHome,
            conversation.cacheHome,
            conversation.stateHome,
            conversation.tmp,
            conversation.project,
        ]) {
            await mkdir(directory, { recursive: true, mode: 0o700 });
        }
        await writeFile(
            join(conversation.project, "claude-flow.config.json"),
            `${JSON.stringify({ daemon: { autostart: false } }, null, 4)}\n`,
            { mode: 0o600 },
        );
        const child = spawnHidden(
            paths.node,
            [paths.rufloJs, "mcp", "start", "--tools", "task,session"],
            {
                cwd: conversation.project,
                env,
                detached: true,
                stdio: ["pipe", "pipe", "pipe"],
            },
        ) as ChildProcessWithoutNullStreams;
        return await new Promise<RufloMcpConnection>((resolve, reject) => {
            child.once("spawn", () => {
                try {
                    resolve(new RufloMcpConnection(child));
                } catch (error) {
                    reject(error);
                }
            });
            child.once("error", reject);
        });
    }

    /** Finish the MCP handshake, or throw. */
    async initialize(timeoutMs: number): Promise<void> {
        const reply = await this.#request(
            "initialize",
            {
                protocolVersion: "2024-11-05",
                capabilities: {},
                clientInfo: { name: "happy-agent", version: "1" },
            },
            timeoutMs,
        );
        if (reply.error !== undefined) {
            throw new RufloToolError(`Ruflo refused to start: ${describe(reply.error)}`);
        }
        this.#write({ jsonrpc: "2.0", method: "notifications/initialized" });
    }

    get alive(): boolean {
        return this.#exit === undefined;
    }

    get stopRequested(): boolean {
        return this.#requested;
    }

    /** What Ruflo last wrote to standard error, for a failure message. */
    get stderrTail(): string {
        return this.#stderr;
    }

    /** SIGKILL this server by its own handle, wherever its process group is. */
    kill(): void {
        this.#requested = true;
        this.#child.kill("SIGKILL");
    }

    /** Mark the coming exit as the supervisor's own doing; it is then never counted as a failure. */
    requestStop(): void {
        this.#requested = true;
    }

    /** Call one allowed tool and return its parsed answer; anything else is refused here. */
    async call(
        tool: RufloAllowedTool,
        args: Record<string, unknown>,
        timeoutMs: number,
    ): Promise<Record<string, unknown>> {
        if (!(RUFLO_ALLOWED_TOOLS as readonly string[]).includes(tool)) {
            throw new Error(`Happy Agent never calls the Ruflo tool "${String(tool)}".`);
        }
        const reply = await this.#request("tools/call", { name: tool, arguments: args }, timeoutMs);
        if (reply.error !== undefined) {
            throw new RufloToolError(`Ruflo ${tool} failed: ${describe(reply.error)}`);
        }
        const result = reply.result as
            | { isError?: boolean; content?: { type?: string; text?: string }[] }
            | undefined;
        const text = result?.content?.[0]?.text;
        let parsed: unknown;
        try {
            parsed = typeof text === "string" ? JSON.parse(text) : undefined;
        } catch {
            parsed = undefined;
        }
        if (
            result?.isError === true ||
            typeof parsed !== "object" ||
            parsed === null ||
            (parsed as { success?: unknown }).success === false
        ) {
            throw new RufloToolError(`Ruflo ${tool} failed: ${describe(parsed ?? text)}`);
        }
        return parsed as Record<string, unknown>;
    }

    #request(method: string, params: unknown, timeoutMs: number): Promise<JsonRpcMessage> {
        if (this.#exit !== undefined || !this.#child.stdin.writable) {
            return Promise.reject(new RufloToolError("Ruflo has stopped."));
        }
        const id = ++this.#nextId;
        return new Promise<JsonRpcMessage>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.#pending.delete(id);
                reject(new RufloToolError(`Ruflo did not answer ${method} in time.`));
            }, timeoutMs);
            this.#pending.set(id, {
                resolve: (message) => {
                    clearTimeout(timer);
                    resolve(message);
                },
                reject: (error) => {
                    clearTimeout(timer);
                    reject(error);
                },
            });
            this.#write({ jsonrpc: "2.0", id, method, params });
        });
    }

    #write(message: unknown): void {
        if (!this.#child.stdin.writable) return;
        this.#child.stdin.write(`${JSON.stringify(message)}\n`);
    }
}

interface JsonRpcMessage {
    readonly id?: unknown;
    readonly result?: unknown;
    readonly error?: unknown;
}

function describe(value: unknown): string {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return (text ?? "no detail").slice(0, 512);
}
