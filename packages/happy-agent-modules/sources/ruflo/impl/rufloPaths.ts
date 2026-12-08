import { join } from "node:path";

/** Where Ruflo lives inside its installation-private home, which the config module resolves. */
export interface RufloPaths {
    readonly home: string;
    /** The pinned runtime `npm ci` builds; its presence is what "installed" means. */
    readonly runtime: string;
    readonly rufloJs: string;
    readonly rufloPackageJson: string;
    readonly cliPackageJson: string;
    /** A directory holding only `node`: the whole executable search path Ruflo is given. */
    readonly bin: string;
    readonly node: string;
    /** One isolated home per conversation, each with its own XDG directories and project. */
    readonly conversations: string;
    readonly npmCache: string;
    readonly installHome: string;
}

export function rufloPaths(home: string): RufloPaths {
    const runtime = join(home, "runtime");
    const bin = join(home, "bin");
    return {
        home,
        runtime,
        rufloJs: join(runtime, "node_modules", "ruflo", "bin", "ruflo.js"),
        rufloPackageJson: join(runtime, "node_modules", "ruflo", "package.json"),
        cliPackageJson: join(runtime, "node_modules", "@claude-flow", "cli", "package.json"),
        bin,
        node: join(bin, "node"),
        conversations: join(home, "conversations"),
        npmCache: join(home, "npm-cache"),
        installHome: join(home, "install-home"),
    };
}

/** One conversation's isolated Ruflo world. Nothing in it is shared with the person's own home. */
export interface RufloConversationPaths {
    readonly root: string;
    readonly home: string;
    readonly configHome: string;
    readonly dataHome: string;
    readonly cacheHome: string;
    readonly stateHome: string;
    readonly tmp: string;
    /** Ruflo's working directory and project root; its `.claude-flow/` store lives here. */
    readonly project: string;
    /** Ruflo's per-project trust material, kept outside the project in the config home. */
    readonly policyTrust: string;
}

const AGENT_ID = /^[a-z0-9]{2,64}$/;

export function rufloConversationPaths(paths: RufloPaths, agentId: string): RufloConversationPaths {
    if (!AGENT_ID.test(agentId)) throw new Error("The agent ID is invalid.");
    const root = join(paths.conversations, agentId);
    const configHome = join(root, "xdg", "config");
    return {
        root,
        home: join(root, "home"),
        configHome,
        dataHome: join(root, "xdg", "data"),
        cacheHome: join(root, "xdg", "cache"),
        stateHome: join(root, "xdg", "state"),
        tmp: join(root, "tmp"),
        project: join(root, "project"),
        policyTrust: join(configHome, "ruflo", "policy-trust"),
    };
}
