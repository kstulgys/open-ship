import type { Clock } from "../../src/durable/durable.ts";

/**
 * A clock that tests can move forward. It runs with the system clock, plus every `advance`. A timer fires after its
 * delay in real time, or at once when `advance` moves the clock past its time, so a Run that sleeps for days wakes
 * when a test moves the clock.
 */
export class TestClock implements Clock {
	#offset = 0;
	readonly #timers = new Set<{ due: number; fire: () => void }>();
	readonly #followers = new Set<(ms: number) => void>();

	now(): number {
		return Date.now() + this.#offset;
	}

	setTimer(callback: () => void, delayMs: number, background: boolean): () => void {
		const timer = { due: this.now() + delayMs, fire: () => {} };
		const real = setTimeout(() => timer.fire(), Math.min(Math.max(delayMs, 0), 2 ** 31 - 1));
		if (background) real.unref();
		const disarm = () => {
			clearTimeout(real);
			this.#timers.delete(timer);
		};
		timer.fire = () => {
			disarm();
			callback();
		};
		this.#timers.add(timer);
		return disarm;
	}

	/** Call `follower` with each move of the clock, such as the Effect test clock of the Instance program. Returns a stop function. */
	follow(follower: (ms: number) => void): () => void {
		this.#followers.add(follower);
		return () => void this.#followers.delete(follower);
	}

	/** Move the clock forward by `ms` and fire each timer that is due. */
	advance(ms: number): void {
		this.#offset += ms;
		for (const follower of this.#followers) follower(ms);
		const now = this.now();
		for (const timer of [...this.#timers]) if (timer.due <= now) timer.fire();
	}
}
