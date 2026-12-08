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

/** A success closes the breaker and forgets earlier failures. */
export function rufloBreakerSucceeded(state: RufloBreakerState): RufloBreakerState {
    const { probe: _probe, lastFailure: _lastFailure, ...rest } = state;
    return { ...rest, phase: "closed", failures: 0 };
}

/**
 * A failure while half-open reopens the breaker for another cooldown. A closed breaker counts it
 * and opens at the threshold. An open breaker only remembers it.
 */
export function rufloBreakerFailed(
    state: RufloBreakerState,
    now: number,
    reason: string,
    options: RufloBreakerOptions,
): RufloBreakerState {
    const { probe: _probe, ...rest } = state;
    const lastFailure = reason.slice(0, 1_024);
    if (state.phase === "half_open") return { ...rest, phase: "open", openedAt: now, lastFailure };
    const failures = state.failures + 1;
    if (state.phase === "closed" && failures >= options.threshold) {
        return { ...rest, phase: "open", openedAt: now, failures, lastFailure };
    }
    return { ...rest, failures, lastFailure };
}

/** A lease held by another daemon life is released at once: that life can never finish it. */
export function rufloBreakerReleaseForeign(
    state: RufloBreakerState,
    owner: string,
): RufloBreakerState {
    if (state.probe === undefined || state.probe.owner === owner) return state;
    const { probe: _probe, ...rest } = state;
    return rest;
}
