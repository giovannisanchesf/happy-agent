import { createAgentGym, type AgentGym, type GymTurn } from "@slopus/happy-agent-gym";
import type { HappyAgentEvent } from "@slopus/happy-agent-client";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Archiving a conversation for presentation is a per-person user setting, never the agent's own
 * archival: `happy-desktop.agent.<agentId>` holds `{ "archived": true }` while the person keeps the
 * conversation out of their list, and a clear (`null`) brings it back. One key per conversation
 * keeps concurrent changes to different conversations from overwriting each other. The daemon
 * keeps the value opaque, so these scenarios prove what that convention relies on: the
 * conversation, its run, its processes and its subtasks never notice, and each conversation's
 * entry stays exact, reversible, bounded, and durable.
 */
const presentationKey = (agentId: string) => `happy-desktop.agent.${agentId}`;
const ARCHIVED = { archived: true };
const UNSET = { value: null, updatedAt: null, version: null };
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
/** Lifecycle, run, and process changes a presentation archive must never cause. */
const LIFECYCLE_EVENT = /^(agent|run|message|process|workspace|project|bot)\./u;

const running = new Set<AgentGym>();
afterEach(async () => {
    await Promise.all([...running].map(async (gym) => await gym.dispose()));
    running.clear();
}, 30_000);

const text = (value: string): GymTurn => ({ content: [{ type: "text", text: value }] });

/** Every event after `cursor`, oldest first. */
async function eventsAfter(gym: AgentGym, cursor: string): Promise<HappyAgentEvent[]> {
    const events: HappyAgentEvent[] = [];
    for (let after = cursor; ; ) {
        const page = await gym.client.getEvents({ after, limit: 1_000 });
        events.push(...page.events);
        if (page.cursor === page.latestCursor) return events;
        after = page.cursor;
    }
}

async function settingEventsAfter(gym: AgentGym, cursor: string) {
    return (await eventsAfter(gym, cursor)).flatMap((event) =>
        event.type === "user_settings.updated" ? [event.payload] : [],
    );
}

async function latestCursor(gym: AgentGym): Promise<string> {
    return (await gym.client.getEvents({ limit: 1 })).latestCursor;
}

/** The agents of a project's root workspace, once the project has finished initializing. */
async function rootWorkspaceAgents(gym: AgentGym, projectId: string) {
    await gym.waitUntil(async () => {
        const { project } = await gym.client.getProject(projectId);
        return project.initialization.status === "ready" ? project : undefined;
    }, "the project to finish initializing");
    return (await gym.client.getWorkspace(projectId)).workspace.agents;
}

describe("a conversation archived for presentation", () => {
    it("keeps its run, its running process, and its lifecycle untouched, and comes back", async () => {
        const calls = new Map<string, number>();
        let gym: AgentGym | undefined = undefined;
        gym = await createAgentGym({
            timeoutMs: 20_000,
            inference: (request) => {
                if (request.sessionId.startsWith("naming:")) return text("Background ticker");
                const call = calls.get(request.sessionId) ?? 0;
                calls.set(request.sessionId, call + 1);
                if (request.sessionId !== gym?.defaultSessionId) return text("Still answering.");
                if (call === 0) {
                    return {
                        content: [
                            {
                                type: "tool_call",
                                name: "exec_command",
                                callId: "startticker",
                                arguments: {
                                    cmd: "while true; do echo tick >> ticks.log; sleep 0.05; done",
                                    max_output_tokens: 1_000,
                                    yield_time_ms: 250,
                                },
                            },
                        ],
                    };
                }
                return text("The ticker is running.");
            },
        });
        running.add(gym);
        const agentId = gym.defaultSessionId;
        const key = presentationKey(agentId);
        const ticks = async () =>
            (await gym!.readFile("ticks.log").catch(() => "")).split("\n").length;

        await gym.send("Start the ticker in the background.", { permissionMode: "full_access" });
        const ticker = await gym.waitUntil(async () => {
            const activity = await gym!.client.getAgentActivity(agentId);
            return activity.processes.find((process) => process.status === "running");
        }, "the ticker to run");
        await gym.waitUntil(async () => {
            const { agent } = await gym!.client.getAgent(agentId);
            return agent.titleStatus === "ready" && agent.status === "idle" ? agent : undefined;
        }, "the conversation to settle with its title");
        const ticking = await ticks();
        await gym.waitUntil(
            async () => ((await ticks()) > ticking ? true : undefined),
            "the ticker to write",
        );
        const before = (await gym.client.getAgent(agentId)).agent;
        expect(before).toMatchObject({
            archivedAt: null,
            canSendMessages: true,
            processes: { running: 1 },
        });
        const beforeArchive = await latestCursor(gym);

        // The person archives the conversation for presentation, as the desktop or a phone would.
        const archivedAt = Date.now() - 60_000;
        const archived = await gym.client.saveUserSetting(key, {
            mutationId: "archive-for-presentation",
            value: ARCHIVED,
            updatedAt: archivedAt,
        });
        expect(archived.setting).toEqual({
            key,
            value: ARCHIVED,
            updatedAt: archivedAt,
            version: expect.stringMatching(UUID_V7),
        });

        // The process that was already running keeps working after the archive.
        const atArchive = await ticks();
        await gym.waitUntil(
            async () => ((await ticks()) > atArchive + 10 ? true : undefined),
            "the ticker to keep writing after the presentation archive",
        );
        expect((await gym.client.getAgentActivity(agentId)).processes).toEqual([
            expect.objectContaining({ id: ticker.id, status: "running", exitCode: null }),
        ]);

        // Only the setting changed: the agent resource, its version, and its lists are the same.
        expect((await gym.client.getAgent(agentId)).agent).toEqual(before);
        const afterArchive = await eventsAfter(gym, beforeArchive);
        expect(afterArchive.filter((event) => LIFECYCLE_EVENT.test(event.type))).toEqual([]);
        expect(await settingEventsAfter(gym, beforeArchive)).toEqual([
            { setting: archived.setting, mutationId: "archive-for-presentation" },
        ]);
        const bootstrap = await gym.client.getDesktopBootstrap();
        expect(bootstrap.userSettings).toContainEqual(archived.setting);
        expect(
            bootstrap.projects.flatMap((project) => project.agents.map((agent) => agent.id)),
        ).toContain(agentId);
        expect((bootstrap.archivedAgents ?? []).map((agent) => agent.id)).not.toContain(agentId);

        // Reversal is a clear, and the process is still running after it.
        const shown = await gym.client.saveUserSetting(key, {
            mutationId: "show-again",
            value: null,
            updatedAt: archivedAt + 10_000,
        });
        expect(shown.setting).toEqual({
            key,
            value: null,
            updatedAt: archivedAt + 10_000,
            version: expect.stringMatching(UUID_V7),
        });
        expect(shown.setting.version! > archived.setting.version!).toBe(true);
        const atShow = await ticks();
        await gym.waitUntil(
            async () => ((await ticks()) > atShow + 10 ? true : undefined),
            "the ticker to keep writing after the conversation is shown again",
        );
        expect((await gym.client.getAgent(agentId)).agent).toEqual(before);

        // A stale device that still thinks it is archived cannot undo the clear, and says nothing.
        const beforeStale = await latestCursor(gym);
        expect(
            await gym.client.saveUserSetting(key, { value: ARCHIVED, updatedAt: archivedAt }),
        ).toEqual(shown);
        expect(await settingEventsAfter(gym, beforeStale)).toEqual([]);

        // The state is idempotent, the events are not: a retried archive stores the same value
        // under a newer version and announces each applied write, so clients keep the greater
        // version per key. A retry that arrives after a newer change from another device is
        // ignored instead of clobbering it.
        const beforeRetry = await latestCursor(gym);
        const again = { value: ARCHIVED, updatedAt: archivedAt + 20_000, mutationId: "again" };
        const first = await gym.client.saveUserSetting(key, again);
        const retried = await gym.client.saveUserSetting(key, again);
        expect(retried.setting).toEqual({ ...first.setting, version: retried.setting.version });
        expect(retried.setting.version! > first.setting.version!).toBe(true);
        const elsewhere = await gym.client.saveUserSetting(key, {
            value: null,
            updatedAt: archivedAt + 30_000,
        });
        expect(await gym.client.saveUserSetting(key, again)).toEqual(elsewhere);
        expect(await settingEventsAfter(gym, beforeRetry)).toEqual([
            { setting: first.setting, mutationId: "again" },
            { setting: retried.setting, mutationId: "again" },
            { setting: elsewhere.setting },
        ]);

        // A conversation archived for presentation still takes messages and runs, which its own
        // archival would refuse.
        const second = await gym.client.createAgent({
            workspaceId: before.workspaceId,
            title: "Second conversation",
        });
        const secondKey = presentationKey(second.agent.id);
        await gym.client.saveUserSetting(secondKey, { value: ARCHIVED });
        await gym.send("Are you still there?", { sessionId: second.agent.id });
        expect(
            gym.inference.requests.some(
                (request) =>
                    request.sessionId === second.agent.id &&
                    JSON.stringify(request.messages).includes("Are you still there?"),
            ),
        ).toBe(true);
        expect(JSON.stringify(await gym.history(second.agent.id))).toContain("Still answering.");
        expect((await gym.client.getAgent(second.agent.id)).agent).toMatchObject({
            archivedAt: null,
            canSendMessages: true,
            status: "idle",
        });

        // A restart keeps each person's choice and the conversations exactly as they were.
        const kept = (await gym.client.getUserSettings()).settings;
        await gym.restart();
        expect((await gym.client.getUserSettings()).settings).toEqual(kept);
        expect((await gym.client.getUserSetting(key)).setting).toEqual(elsewhere.setting);
        expect((await gym.client.getUserSetting(secondKey)).setting.value).toEqual(ARCHIVED);
        for (const id of [agentId, second.agent.id]) {
            expect((await gym.client.getAgent(id)).agent).toMatchObject({
                archivedAt: null,
                canSendMessages: true,
            });
        }
        expect(gym.inference.unscripted).toEqual([]);
        expect(gym.errors).toEqual([]);
    }, 60_000);

    it("keys each conversation by its exact ID, so concurrent changes never overwrite another's", async () => {
        const gym = await createAgentGym({ inference: () => text("Nothing to do.") });
        running.add(gym);
        const workspaceId = (await gym.client.getAgent(gym.defaultSessionId)).agent.workspaceId;
        // The shortest agent ID, one that extends it, and the longest one an agent accepts here.
        const longest = `p${"0".repeat(31)}`;
        for (const id of ["pa", "pab", longest]) {
            await gym.client.createAgent({ workspaceId, id, title: `Conversation ${id}` });
        }
        // Even the longest ID the API allows a client to supply fits in a key.
        const widest = presentationKey(`p${"0".repeat(95)}`);
        expect(widest).toHaveLength(116);
        expect((await gym.client.saveUserSetting(widest, { value: null })).setting.key).toBe(
            widest,
        );

        // Two devices archive different conversations at the same moment; every change is kept.
        const at = Date.now() - 60_000;
        const archivedIds = ["pa", longest, gym.defaultSessionId];
        const written = await Promise.all(
            archivedIds.map((id) =>
                gym.client.saveUserSetting(presentationKey(id), { value: ARCHIVED, updatedAt: at }),
            ),
        );
        expect(written.map((response) => response.setting)).toEqual(
            archivedIds.map((id) =>
                expect.objectContaining({ key: presentationKey(id), value: ARCHIVED }),
            ),
        );
        expect(await gym.client.getUserSetting(presentationKey("pab"))).toEqual({
            setting: { key: presentationKey("pab"), ...UNSET },
        });

        // One list under one key would lose one of two concurrent additions, because the whole
        // key is last-write-wins. That is why each conversation has a key of its own.
        const listKey = "happy-desktop.archivedAgentList";
        const listAt = await gym.client.saveUserSetting(listKey, { value: [], updatedAt: at });
        const read = (await gym.client.getUserSetting(listKey)).setting.value as string[];
        await Promise.all([
            gym.client.saveUserSetting(listKey, { value: [...read, "pa"], updatedAt: at + 1 }),
            gym.client.saveUserSetting(listKey, { value: [...read, "pab"], updatedAt: at + 2 }),
        ]);
        expect((await gym.client.getUserSetting(listKey)).setting).toMatchObject({
            value: ["pab"],
            updatedAt: at + 2,
        });
        expect(listAt.setting.value).toEqual([]);

        // Two devices race on one conversation: the newer change wins whatever arrives last.
        await Promise.all([
            gym.client.saveUserSetting(presentationKey("pa"), { value: null, updatedAt: at + 1 }),
            gym.client.saveUserSetting(presentationKey("pa"), {
                value: ARCHIVED,
                updatedAt: at + 2,
            }),
            gym.client.saveUserSetting(presentationKey("pab"), {
                value: ARCHIVED,
                updatedAt: at + 1,
            }),
            gym.client.saveUserSetting(presentationKey("pab"), { value: null, updatedAt: at + 2 }),
        ]);
        expect((await gym.client.getUserSetting(presentationKey("pa"))).setting.value).toEqual(
            ARCHIVED,
        );
        expect((await gym.client.getUserSetting(presentationKey("pab"))).setting.value).toBeNull();

        // An equal time is not older, so the later arrival applies; a clock running ahead counts
        // as the daemon's own time and cannot lock the key against an honest later change.
        const tie = await gym.client.saveUserSetting(presentationKey("pab"), {
            value: ARCHIVED,
            updatedAt: at + 2,
        });
        expect(tie.setting).toMatchObject({ value: ARCHIVED, updatedAt: at + 2 });
        const ahead = await gym.client.saveUserSetting(presentationKey("pab"), {
            value: null,
            updatedAt: Date.now() + 3_600_000,
        });
        expect(ahead.setting.updatedAt!).toBeLessThanOrEqual(Date.now());
        expect(
            (
                await gym.client.saveUserSetting(presentationKey("pab"), {
                    value: ARCHIVED,
                    updatedAt: Date.now(),
                })
            ).setting.value,
        ).toEqual(ARCHIVED);

        // The setting never tells anyone whether a conversation exists: a key for an unknown agent
        // is stored like any other and changes nothing.
        const unknown = await gym.client.saveUserSetting(presentationKey("nosuchagent"), {
            value: ARCHIVED,
        });
        expect(unknown.setting).toMatchObject({ value: ARCHIVED, version: expect.any(String) });
        await expect(gym.client.getAgent("nosuchagent")).rejects.toMatchObject({ status: 404 });

        // Every conversation is still an active member of its workspace.
        const agents = await rootWorkspaceAgents(gym, workspaceId);
        expect(agents.map((agent) => agent.id).sort()).toEqual(
            [gym.defaultSessionId, longest, "pa", "pab"].sort(),
        );
        expect(agents.every((agent) => agent.archivedAt === null)).toBe(true);
        expect(gym.errors).toEqual([]);
    });

    it("refuses an archive past the person's 1,000 settings item by item and recovers with a clear", async () => {
        const gym = await createAgentGym({ inference: () => text("Nothing to do.") });
        running.add(gym);
        const workspaceId = (await gym.client.getAgent(gym.defaultSessionId)).agent.workspaceId;
        const ids: string[] = [];
        for (const name of ["one", "two", "three"]) {
            ids.push(
                (await gym.client.createAgent({ workspaceId, title: `Conversation ${name}` })).agent
                    .id,
            );
        }
        // 999 other conversations are already archived for presentation, leaving one place.
        for (let index = 0; index < 999; index += 1) {
            await gym.client.saveUserSetting(presentationKey(`filler${String(index)}`), {
                value: ARCHIVED,
            });
        }
        const cursor = await latestCursor(gym);

        // A batch is one request per conversation: exactly one takes the last place, the others
        // are refused on their own, and nothing about them changes.
        const at = Date.now() - 60_000;
        const results = await Promise.allSettled(
            ids.map((id) =>
                gym.client.saveUserSetting(presentationKey(id), { value: ARCHIVED, updatedAt: at }),
            ),
        );
        const applied = results.flatMap((result, index) =>
            result.status === "fulfilled" ? [ids[index]!] : [],
        );
        const refused = ids.filter((id) => !applied.includes(id));
        expect(applied).toHaveLength(1);
        for (const result of results) {
            if (result.status === "rejected") {
                expect(result.reason).toMatchObject({ status: 409, code: "settings_full" });
                expect(String((result.reason as Error).message)).toContain("1,000");
            }
        }
        for (const id of refused) {
            expect(await gym.client.getUserSetting(presentationKey(id))).toEqual({
                setting: { key: presentationKey(id), ...UNSET },
            });
        }
        expect((await settingEventsAfter(gym, cursor)).map((event) => event.setting.key)).toEqual([
            presentationKey(applied[0]!),
        ]);

        // Showing a conversation again is never refused, even when full, and frees its place, so
        // the refused archive succeeds when it is retried unchanged.
        await gym.client.saveUserSetting(presentationKey("filler0"), { value: null });
        const retried = await gym.client.saveUserSetting(presentationKey(refused[0]!), {
            value: ARCHIVED,
            updatedAt: at,
        });
        expect(retried.setting).toMatchObject({ value: ARCHIVED, updatedAt: at });
        await expect(
            gym.client.saveUserSetting(presentationKey(refused[1]!), {
                value: ARCHIVED,
                updatedAt: at,
            }),
        ).rejects.toMatchObject({ status: 409, code: "settings_full" });

        // None of this reached the conversations.
        const agents = await rootWorkspaceAgents(gym, workspaceId);
        expect(agents.every((agent) => agent.archivedAt === null)).toBe(true);
        expect(agents.map((agent) => agent.id)).toEqual(
            expect.arrayContaining([gym.defaultSessionId, ...ids]),
        );
        expect(gym.errors).toEqual([]);
    }, 60_000);

    it("covers a subtask without its final archival, so the subtask can come back", async () => {
        const pending = new Map<string, { callId: string; turn: GymTurn }>();
        const gym = await createAgentGym({
            timeoutMs: 20_000,
            inference: (request) => {
                const command = pending.get(request.sessionId);
                if (
                    command !== undefined &&
                    !JSON.stringify(request.messages).includes(command.callId)
                ) {
                    return command.turn;
                }
                pending.delete(request.sessionId);
                return text("Settled.");
            },
        });
        running.add(gym);
        const bot = (await gym.client.createBot({ name: "Coordinator" })).bot;
        pending.set(bot.agent.id, {
            callId: "createpresentationsubtask",
            turn: {
                content: [
                    {
                        type: "tool_call",
                        name: "create_subtask",
                        callId: "createpresentationsubtask",
                        arguments: {
                            title: "Presentation subtask",
                            text: "Work on the presentation subtask.",
                            model: gym.selection.modelId,
                            effort: gym.selection.effort,
                            provider: gym.selection.providerId,
                        },
                    },
                ],
            },
        });
        await gym.send("Create the presentation subtask.", { sessionId: bot.agent.id });
        const subtask = await gym.waitUntil(async () => {
            const { subagents } = await gym.client.getAgentActivity(bot.agent.id);
            return subagents.find((agent) => agent.title === "Presentation subtask");
        }, "the subtask");
        await gym.waitUntil(async () => {
            const { agent } = await gym.client.getAgent(subtask.id);
            return agent.status === "idle" ? agent : undefined;
        }, "the subtask to settle");
        const before = (await gym.client.getAgent(subtask.id)).agent;
        expect(before).toMatchObject({
            subtask: true,
            userVisible: true,
            archivedAt: null,
            canSendMessages: true,
        });
        const key = presentationKey(subtask.id);

        await gym.client.saveUserSetting(key, { value: ARCHIVED });
        expect((await gym.client.getAgent(subtask.id)).agent).toEqual(before);
        expect(
            (await gym.client.getAgent(bot.agent.id)).agent.subtasks?.map((agent) => agent.id),
        ).toContain(subtask.id);
        await gym.send("A follow-up while it is out of sight.", { sessionId: subtask.id });
        expect(
            gym.inference.requests.some(
                (request) =>
                    request.sessionId === subtask.id &&
                    JSON.stringify(request.messages).includes(
                        "A follow-up while it is out of sight.",
                    ),
            ),
        ).toBe(true);

        // Unlike the subtask's own archival, which is final, the presentation archive reverses.
        const shown = await gym.client.saveUserSetting(key, { value: null });
        expect(shown.setting).toMatchObject({ key, value: null });
        expect((await gym.client.getAgent(subtask.id)).agent).toMatchObject({
            archivedAt: null,
            canSendMessages: true,
        });
        expect(gym.inference.unscripted).toEqual([]);
        expect(gym.errors).toEqual([]);
    }, 60_000);
});
