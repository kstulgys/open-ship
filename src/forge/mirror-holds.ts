// The holds on the bare git mirrors of a Forge: a shared hold for the work that reads and writes a mirror (an export, a
// push), and a hold alone for a `git gc` of it.

/**
 * The holds on the bare mirrors of one Forge. An export or a push holds its mirror shared: they can run at the same
 * time. A `git gc` holds its mirror alone, because it can delete objects that a fetch or an unbundle has written and
 * no ref holds yet. A hold waits for each hold that asked before it, so a gc does not wait for ever behind exports.
 */
export function createMirrorHolds() {
	type State = { shared: number; alone: boolean; waiting: { alone: boolean; start: () => void }[] };
	const states = new Map<string, State>();
	return async function hold<T>(path: string, alone: boolean, work: () => Promise<T>): Promise<T> {
		let state = states.get(path);
		if (!state) {
			state = { shared: 0, alone: false, waiting: [] };
			states.set(path, state);
		}
		const s = state;
		const fits = (asksAlone: boolean) => !s.alone && (!asksAlone || s.shared === 0);
		const take = (asksAlone: boolean) => {
			if (asksAlone) s.alone = true;
			else s.shared++;
		};
		if (s.waiting.length === 0 && fits(alone)) take(alone);
		else await new Promise<void>((start) => s.waiting.push({ alone, start }));
		try {
			return await work();
		} finally {
			if (alone) s.alone = false;
			else s.shared--;
			while (s.waiting.length > 0 && fits(s.waiting[0]!.alone)) {
				const next = s.waiting.shift()!;
				take(next.alone);
				next.start();
			}
			if (s.shared === 0 && !s.alone && s.waiting.length === 0) states.delete(path);
		}
	};
}
