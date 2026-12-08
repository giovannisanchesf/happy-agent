import type { RufloBreakerState, RufloRefusal } from "../Ruflo.js";

export interface RufloBreakerOptions {
    /** Consecutive failures that open a closed breaker. */
    readonly threshold: number;
    /** How long an open breaker refuses before it lets one probe through. */
    readonly cooldownMs: number;
    /** How long a probe holds the half-open breaker before another may be granted. */
    readonly probeLeaseMs: number;
}

export const RUFLO_BREAKER_INITIAL: RufloBreakerState = {
    phase: "closed",
    failures: 0,
    openedAt: 0,
    version: 0,
};

/** What the breaker says about one more attempt, and what it becomes if the attempt is taken. */
export type RufloBreakerDecision =
    | { readonly kind: "allow"; readonly probe: false }
    | { readonly kind: "allow"; readonly probe: true; readonly next: RufloBreakerState }
    | { readonly kind: "refuse"; readonly refusal: RufloRefusal };

/**
 * Decide one attempt. Reading this decision changes nothing; only a caller that acquires stores
 * `next`. A probe is a lease with a deadline and an owner, so a half-open breaker whose probe
 * holder vanished opens up again once the lease runs out, and a new daemon life can release a
 * lease the previous life held.
 */
export function rufloBreakerDecide(
    state: RufloBreakerState,
    now: number,
    owner: string,
    options: RufloBreakerOptions,
): RufloBreakerDecision {
    if (state.phase === "closed") return { kind: "allow", probe: false };
    if (state.phase === "open" && now - state.openedAt < options.cooldownMs) {
        return { kind: "refuse", refusal: "breakerOpen" };
    }
    if (state.probe !== undefined && state.probe.leaseUntil > now) {
        return { kind: "refuse", refusal: "halfOpenProbeBusy" };
    }
    return {
        kind: "allow",
        probe: true,
        next: {
            ...state,
            phase: "half_open",
            probe: { owner, leaseUntil: now + options.probeLeaseMs },
        },
    };
}

/**
 * A success. While closed it forgets earlier failures. Otherwise only the probe's own success
 * closes the breaker: a call that happened to succeed elsewhere, such as finishing an older run
 * on a server that was already up, must not cut the cooldown short. Returns `state` itself when
 * nothing changes.
 */
export function rufloBreakerSucceeded(state: RufloBreakerState, owner?: string): RufloBreakerState {
    const { probe: _probe, lastFailure: _lastFailure, ...rest } = state;
    if (state.phase === "closed") {
        return state.failures === 0 && state.lastFailure === undefined
            ? state
            : { ...rest, failures: 0 };
    }
    if (owner !== undefined && state.phase === "half_open" && state.probe?.owner === owner) {
        return { ...rest, phase: "closed", failures: 0 };
    }
    return state;
}

/**
 * A failure. While closed it is counted, and the breaker opens at the threshold. The probe's own
 * failure reopens a half-open breaker for another cooldown. Any other failure while open or
 * half-open is only remembered: it says nothing about the probe.
 */
export function rufloBreakerFailed(
    state: RufloBreakerState,
    now: number,
    reason: string,
    options: RufloBreakerOptions,
    owner?: string,
): RufloBreakerState {
    const lastFailure = reason.slice(0, 1_024);
    if (owner !== undefined && state.phase === "half_open" && state.probe?.owner === owner) {
        const { probe: _probe, ...rest } = state;
        return { ...rest, phase: "open", openedAt: now, lastFailure };
    }
    if (state.phase !== "closed") return { ...state, lastFailure };
    const failures = state.failures + 1;
    if (failures >= options.threshold) {
        return { ...state, phase: "open", openedAt: now, failures, lastFailure };
    }
    return { ...state, failures, lastFailure };
}

/**
 * A lease held by another daemon life is released at once: that life can never finish it. A
 * probe's owner is `<daemon life>:<operation>`, so `life` matches every probe of this life.
 */
export function rufloBreakerReleaseForeign(
    state: RufloBreakerState,
    life: string,
): RufloBreakerState {
    if (state.probe === undefined || state.probe.owner.startsWith(`${life}:`)) return state;
    const { probe: _probe, ...rest } = state;
    return rest;
}
