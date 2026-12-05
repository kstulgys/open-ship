// What a start or a signal of a Run gives back, as the Dispatcher and the engines read it.

/**
 * `run-active`: a Run of this name is still running (only with `again: "when-idle"`). `spend-stopped`: the
 * `spendStopped` check of the start stopped it.
 */
export type StartRunResult = "started" | "duplicate-request" | "run-exists" | "run-active" | "spend-stopped";

/** `no-run`: no Run of this name is running, so nothing took the event. */
export type SignalRunResult = "delivered" | "duplicate-request" | "no-run";
