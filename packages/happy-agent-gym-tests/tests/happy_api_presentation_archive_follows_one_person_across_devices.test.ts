import {
    HappyAgentClient,
    type HappyAgentEvent,
    type UserSetting,
} from "@slopus/happy-agent-client";
import { createAgentGym, type AgentGym } from "@slopus/happy-agent-gym";
import { afterEach, describe, expect, it } from "vitest";

// The phone is written from API.md alone, independently of the daemon's own pairing code.
import {
    httpPhoneTransport,
    startPhonePairing,
    type PairedPhone,
} from "../../happy-agent-modules/tests/mobileConnector/support/fakePhone.js";
import { surfaceTeamClients } from "./support/surfaceTeamClients.js";

/**
 * A conversation archived for presentation is the person's `happy-desktop.agent.<agentId>` user
 * setting, `{ "archived": true }` until a clear brings the conversation back. Desktop and a
 * directly connected phone read it through bootstrap and the event stream as the same person;
 * another member never sees it. A phone here is the API.md-only fake phone, paired over the
 * daemon's public endpoint like the iOS app's agent connections.
 */
const presentationKey = (agentId: string) => `happy-desktop.agent.${agentId}`;
const ARCHIVED = { archived: true };
const UNSET = { value: null, updatedAt: null, version: null };

/** The connector port the QR names, and the loopback port the public listener binds. */
const CONNECTOR_PORT = 24_883;
const PUBLIC_PORT = 24_884;
const PHONE = `http://127.0.0.1:${String(PUBLIC_PORT)}`;
const MOBILE_CONFIG = `
[feature.mobile_connector]
port = ${String(CONNECTOR_PORT)}
[api]
public_url = "https://agent.example.com:8443"
public_port = ${String(PUBLIC_PORT)}
`;

const running = new Set<AgentGym>();
afterEach(async () => {
    await Promise.all([...running].map(async (gym) => await gym.dispose()));
    running.clear();
}, 30_000);

type DesktopRequest = <Body>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
) => Promise<Body>;

interface MobileConnectorBody {
    readonly mobileConnector: {
        readonly pairing: {
            readonly id: string;
            readonly qr: string | null;
            readonly mobileConfirmed?: boolean;
        };
    };
}

/** Pair a phone through the person's own desktop credential, as Settings does. */
async function pairPhone(
    gym: AgentGym,
    desktop: DesktopRequest,
): Promise<{ readonly phone: HappyAgentClient; readonly deviceId: string }> {
    const started = await desktop<MobileConnectorBody>("POST", "/v0/mobile-connector/pairing");
    const session = await startPhonePairing(
        started.mobileConnector.pairing.qr!,
        httpPhoneTransport(PHONE),
    );
    const confirming = session.confirm();
    await gym.waitUntil(async () => {
        const current = await desktop<MobileConnectorBody>("GET", "/v0/mobile-connector");
        return current.mobileConnector.pairing.mobileConfirmed === true ? true : undefined;
    }, "the phone to confirm the emoji");
    await desktop("POST", "/v0/mobile-connector/pairing/confirm", {
        pairingId: started.mobileConnector.pairing.id,
    });
    const paired: PairedPhone = await confirming;
    return {
        phone: new HappyAgentClient({ endpoint: PHONE, token: paired.deviceToken }),
        deviceId: paired.deviceId,
    };
}

/** A live event stream kept from the moment it opens. */
function follow(client: HappyAgentClient, after: string) {
    const controller = new AbortController();
    const events: HappyAgentEvent[] = [];
    let cursor = after;
    const done = (async () => {
        try {
            for await (const frame of client.streamEvents({ after, signal: controller.signal })) {
                if (frame.kind === "event") {
                    events.push(frame.event);
                    cursor = frame.cursor;
                }
            }
        } catch (error: unknown) {
            if (!controller.signal.aborted) throw error;
        }
    })();
    return {
        events,
        get cursor() {
            return cursor;
        },
        settings: () =>
            events.flatMap((event) =>
                event.type === "user_settings.updated" ? [event.payload] : [],
            ),
        close: async () => {
            controller.abort();
            await done;
        },
    };
}

async function settingIn(
    gym: AgentGym,
    stream: ReturnType<typeof follow>,
    setting: UserSetting,
    description: string,
) {
    return await gym.waitUntil(
        () => stream.settings().find((payload) => payload.setting.version === setting.version),
        description,
    );
}

describe("a presentation archive follows its person", () => {
    it("reaches the person's directly connected phone live, comes back from it, and resyncs after a restart", async () => {
        const gym = await createAgentGym({ config: MOBILE_CONFIG, timeoutMs: 20_000 });
        running.add(gym);
        const desktop: DesktopRequest = (method, path, body) => gym.http.ok(method, path, body);
        const { phone, deviceId } = await pairPhone(gym, desktop);
        const agentId = gym.defaultSessionId;
        const key = presentationKey(agentId);

        const phoneBootstrap = await phone.getDesktopBootstrap();
        expect(phoneBootstrap.userSettings).toEqual([]);
        const phoneStream = follow(phone, phoneBootstrap.cursor);
        const desktopStream = follow(gym.client, phoneBootstrap.cursor);

        // Archived on the desktop, the phone hears it live and reads the same entry.
        const at = Date.now() - 60_000;
        const archived = await gym.client.saveUserSetting(key, {
            mutationId: "desktop-archive",
            value: ARCHIVED,
            updatedAt: at,
        });
        expect(await settingIn(gym, phoneStream, archived.setting, "the phone's event")).toEqual({
            setting: archived.setting,
            mutationId: "desktop-archive",
        });
        expect(await phone.getUserSetting(key)).toEqual(archived);
        expect((await phone.getDesktopBootstrap()).userSettings).toEqual([archived.setting]);
        // The phone still sees the conversation itself as an ordinary active one.
        expect((await phone.getAgent(agentId)).agent).toMatchObject({
            archivedAt: null,
            canSendMessages: true,
        });

        // Shown again from the phone, the desktop hears it the same way.
        const shown = await phone.saveUserSetting(key, {
            mutationId: "phone-show",
            value: null,
            updatedAt: at + 10_000,
        });
        expect(await settingIn(gym, desktopStream, shown.setting, "the desktop's event")).toEqual({
            setting: shown.setting,
            mutationId: "phone-show",
        });
        expect(await gym.client.getUserSetting(key)).toEqual(shown);

        // The phone goes away with its cursor. Meanwhile the desktop archives again and the
        // daemon restarts, so the phone's cursor is gone with the old journal.
        await phoneStream.close();
        await desktopStream.close();
        const phoneCursor = phoneStream.cursor;
        const again = await gym.client.saveUserSetting(key, {
            value: ARCHIVED,
            updatedAt: at + 30_000,
        });
        await gym.restart();
        await expect(phone.getEvents({ after: phoneCursor })).rejects.toMatchObject({
            status: 409,
            body: { code: "cursor_unavailable" },
        });
        // Resync: the snapshot carries the desktop's newer choice. A change the phone queued
        // offline before it is answered with that entry rather than applied.
        const resynced = await phone.getDesktopBootstrap();
        expect(resynced.userSettings).toEqual([again.setting]);
        expect(await phone.saveUserSetting(key, { value: null, updatedAt: at + 20_000 })).toEqual(
            again,
        );

        // Removing the phone ends its access to the person's settings at once.
        await desktop("DELETE", `/v0/mobile-connector/devices/${deviceId}`);
        await expect(phone.getUserSettings()).rejects.toMatchObject({ status: 401 });
        expect(await gym.client.getUserSetting(key)).toEqual(again);
        expect(gym.errors).toEqual([]);
    }, 90_000);

    it("stays with one team member and their own phone, never another member", async () => {
        const team = await surfaceTeamClients({ config: MOBILE_CONFIG, timeoutMs: 20_000 });
        const { gym, alice, bob, tokenFor } = team;
        running.add(gym);
        const endpoint = gym.daemon.httpUrl!;
        const aliceDesktop: DesktopRequest = async (method, path, body) => {
            const response = await fetch(new URL(path, endpoint), {
                method,
                headers: {
                    authorization: `Bearer ${tokenFor("alice")}`,
                    ...(body === undefined ? {} : { "content-type": "application/json" }),
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            });
            if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}.`);
            return (await response.json()) as never;
        };
        const { phone: alicePhone } = await pairPhone(gym, aliceDesktop);
        const agentId = gym.defaultSessionId;
        const key = presentationKey(agentId);

        // Both members see the same active conversation.
        const bobBefore = (await bob.getAgent(agentId)).agent;
        expect(bobBefore).toMatchObject({ archivedAt: null });
        const cursor = (await alice.getEvents({ limit: 1 })).latestCursor;

        // Alice archives it for herself; her phone reads it, Bob reads nothing.
        const at = Date.now() - 60_000;
        const aliceArchived = await alice.saveUserSetting(key, { value: ARCHIVED, updatedAt: at });
        expect(await alicePhone.getUserSetting(key)).toEqual(aliceArchived);
        expect(await bob.getUserSetting(key)).toEqual({ setting: { key, ...UNSET } });
        expect((await bob.getDesktopBootstrap()).userSettings).not.toContainEqual(
            expect.objectContaining({ key }),
        );
        expect((await bob.getAgent(agentId)).agent).toEqual(bobBefore);

        // Both write the same key at once; each keeps only their own entry.
        const [bobArchived] = await Promise.all([
            bob.saveUserSetting(key, { value: ARCHIVED, updatedAt: at + 1 }),
            alice.saveUserSetting(key, { value: ARCHIVED, updatedAt: at - 1 }),
        ]);
        const bobShown = await bob.saveUserSetting(key, { value: null, updatedAt: at + 2 });
        expect(await alicePhone.getUserSetting(key)).toEqual(aliceArchived);
        expect(await alice.getUserSetting(key)).toEqual(aliceArchived);

        // Each member's events carry only their own changes.
        const versionsFor = async (client: HappyAgentClient) => {
            const versions: (string | null)[] = [];
            for (let after = cursor; ; ) {
                const page = await client.getEvents({ after, limit: 1_000 });
                for (const event of page.events) {
                    if (event.type === "user_settings.updated")
                        versions.push(event.payload.setting.version);
                }
                if (page.cursor === page.latestCursor) return versions;
                after = page.cursor;
            }
        };
        expect(await versionsFor(alice)).toEqual([aliceArchived.setting.version]);
        expect(await versionsFor(alicePhone)).toEqual([aliceArchived.setting.version]);
        expect(await versionsFor(bob)).toEqual([
            bobArchived.setting.version,
            bobShown.setting.version,
        ]);

        // Nobody unauthenticated reads anything, and the conversation itself never changed.
        const anonymous = await fetch(new URL("/v0/user-settings", endpoint));
        expect(anonymous.status).toBe(401);
        expect((await alice.getAgent(agentId)).agent).toMatchObject({ archivedAt: null });
        expect(gym.errors).toEqual([]);
    }, 90_000);
});
