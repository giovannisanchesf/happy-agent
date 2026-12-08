import { describe, expect, it } from "vitest";

import type { RufloBreakerState } from "../../sources/ruflo/index.js";
import {
    RUFLO_BREAKER_INITIAL,
    rufloBreakerDecide,
    rufloBreakerFailed,
    rufloBreakerReleaseForeign,
    rufloBreakerSucceeded,
} from "../../sources/ruflo/impl/rufloBreaker.js";

const OPTIONS = { threshold: 3, cooldownMs: 1_000, probeLeaseMs: 5_000 };

function fail(state: RufloBreakerState, now: number): RufloBreakerState {
    return rufloBreakerFailed(state, now, "exit 1", OPTIONS);
}

describe("Ruflo circuit breaker", () => {
    it("opens at the threshold, refuses through the cooldown, and lets exactly one probe through", () => {
        let state = RUFLO_BREAKER_INITIAL;
        state = fail(fail(state, 10), 20);
        expect(state.phase).toBe("closed");
        expect(rufloBreakerDecide(state, 30, "life-a", OPTIONS)).toEqual({
            kind: "allow",
            probe: false,
        });
        state = fail(state, 30);
        expect(state).toMatchObject({ phase: "open", openedAt: 30, failures: 3 });
        expect(rufloBreakerDecide(state, 1_029, "life-a", OPTIONS)).toEqual({
            kind: "refuse",
            refusal: "breakerOpen",
        });

        const probe = rufloBreakerDecide(state, 1_030, "life-a", OPTIONS);
        expect(probe).toMatchObject({ kind: "allow", probe: true });
        if (probe.kind !== "allow" || !probe.probe) throw new Error("expected a probe");
        expect(probe.next).toMatchObject({
            phase: "half_open",
            probe: { owner: "life-a", leaseUntil: 6_030 },
        });
        // Reading again while the probe is out refuses everyone else, the same life included.
        expect(rufloBreakerDecide(probe.next, 1_031, "life-a", OPTIONS)).toEqual({
            kind: "refuse",
            refusal: "halfOpenProbeBusy",
        });
        expect(rufloBreakerDecide(probe.next, 1_031, "life-b", OPTIONS)).toEqual({
            kind: "refuse",
            refusal: "halfOpenProbeBusy",
        });
    });

    it("reopens on a failed probe and closes, forgetting failures, on a successful one", () => {
        const open = fail(fail(fail(RUFLO_BREAKER_INITIAL, 0), 0), 0);
        const decided = rufloBreakerDecide(open, 2_000, "life-a", OPTIONS);
        if (decided.kind !== "allow" || !decided.probe) throw new Error("expected a probe");
        const reopened = fail(decided.next, 2_500);
        expect(reopened).toMatchObject({ phase: "open", openedAt: 2_500 });
        expect(reopened.probe).toBeUndefined();
        expect(rufloBreakerDecide(reopened, 3_000, "life-a", OPTIONS).kind).toBe("refuse");

        const closed = rufloBreakerSucceeded(decided.next);
        expect(closed).toMatchObject({ phase: "closed", failures: 0 });
        expect(closed.probe).toBeUndefined();
        expect(closed.lastFailure).toBeUndefined();
    });

    it("never stays stuck on a probe whose holder vanished (D1)", () => {
        const open = fail(fail(fail(RUFLO_BREAKER_INITIAL, 0), 0), 0);
        const decided = rufloBreakerDecide(open, 1_000, "dead-life", OPTIONS);
        if (decided.kind !== "allow" || !decided.probe) throw new Error("expected a probe");
        const stuck = decided.next;

        // A new daemon life releases the dead life's lease at once.
        const released = rufloBreakerReleaseForeign(stuck, "new-life");
        expect(released.probe).toBeUndefined();
        expect(rufloBreakerDecide(released, 1_001, "new-life", OPTIONS)).toMatchObject({
            kind: "allow",
            probe: true,
        });
        // Its own lease is kept.
        expect(rufloBreakerReleaseForeign(stuck, "dead-life")).toBe(stuck);
        // Even without a restart, the lease expires on its own.
        expect(rufloBreakerDecide(stuck, 6_001, "other", OPTIONS)).toMatchObject({
            kind: "allow",
            probe: true,
        });
    });
});
