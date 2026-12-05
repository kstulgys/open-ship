/**
 * Wait until `check` answers true, asking it every 500 ms. A check that throws counts as false. After `ms`, throw an
 * error that names `what`, with the text of `detail` when it is given.
 */
export async function until(check: () => Promise<boolean> | boolean, ms: number, what: string, detail?: () => Promise<string> | string): Promise<void> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await Promise.resolve().then(check).catch(() => false)) return;
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	throw new Error(`Timed out: ${what}.${detail ? `\n${await detail()}` : ""}`);
}
