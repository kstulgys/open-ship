// Small file system helpers.
import { stat } from "node:fs/promises";

/** True when a file or folder exists at `path`. */
export async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}
