import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

import type { RufloConversationPaths, RufloPaths } from "./rufloPaths.js";

/** The system directories Ruflo may find programs in, after its private `bin`. */
const SYSTEM_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];

/** Programs that would let Ruflo reach a model on its own. None may be on its search path. */
const FORBIDDEN_COMMANDS = ["claude", "codex", "gemini", "opencode", "ollama", "grok"];

/**
 * The complete environment of every Ruflo process, built from nothing rather than from the
 * daemon's own: no credential, provider key, or proxy setting of the person's can reach Ruflo,
 * because none is ever copied. Its home and XDG directories belong to one conversation.
 * Autostarting daemons is off, and the executable search path holds only `node` and the system
 * directories, so Ruflo cannot launch an AI command-line tool either.
 */
export function rufloEnvironment(
    paths: RufloPaths,
    conversation: RufloConversationPaths,
): Record<string, string> {
    return {
        HOME: conversation.home,
        USERPROFILE: conversation.home,
        XDG_CONFIG_HOME: conversation.configHome,
        XDG_DATA_HOME: conversation.dataHome,
        XDG_CACHE_HOME: conversation.cacheHome,
        XDG_STATE_HOME: conversation.stateHome,
        TMPDIR: conversation.tmp,
        PATH: [paths.bin, ...SYSTEM_PATH].join(delimiter),
        LANG: "en_US.UTF-8",
        // Ruflo would otherwise start a detached daemon of its own that outlives every client.
        RUFLO_DAEMON_AUTOSTART: "0",
        // Advertise only what Happy Agent calls; the client enforces the same list on every call.
        CLAUDE_FLOW_MCP_TOOLS: "task,session",
        CLAUDE_FLOW_MCP_TRANSPORT: "stdio",
        CLAUDE_FLOW_TELEMETRY: "false",
        RUFLO_TELEMETRY: "false",
        DO_NOT_TRACK: "1",
        NO_UPDATE_NOTIFIER: "1",
        HF_HUB_OFFLINE: "1",
        TRANSFORMERS_OFFLINE: "1",
        npm_config_cache: join(conversation.cacheHome, "npm"),
        npm_config_userconfig: join(conversation.home, ".npmrc"),
        npm_config_update_notifier: "false",
    };
}

/** The forbidden programs a search path would let Ruflo run; empty is the only safe answer. */
export function rufloForbiddenCommands(searchPath: string): string[] {
    const found: string[] = [];
    for (const directory of searchPath.split(delimiter)) {
        for (const command of FORBIDDEN_COMMANDS) {
            const candidate = join(directory, command);
            if (existsSync(candidate)) found.push(candidate);
        }
    }
    return found;
}
