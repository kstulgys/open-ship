/**
 * The clock of the Instance. Tests give a clock they can move forward; the default is the system clock with
 * `setTimeout`. `setTimer` calls `callback` once, about `delayMs` later on this clock, and returns a function that
 * disarms it; `background` timers only free memory and must not keep the process alive.
 */
export interface Clock {
	now(): number;
	setTimer(callback: () => void, delayMs: number, background: boolean): (() => void) | undefined;
}

export const SYSTEM_CLOCK: Clock = {
	now: () => Date.now(),
	setTimer(callback, delayMs, background) {
		const timer = setTimeout(callback, Math.min(Math.max(delayMs, 0), 2 ** 31 - 1));
		if (background) timer.unref();
		return () => clearTimeout(timer);
	},
};
