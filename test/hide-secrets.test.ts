import { describe, expect, it } from "vitest";
import { hideSecrets } from "../src/sandbox/hide-secrets.ts";

describe("hideSecrets", () => {
	it("replaces each value with ***", () => {
		expect(hideSecrets("token=canary-1 and again canary-1.", ["canary-1"])).toBe("token=*** and again ***.");
	});

	it("replaces the base64 form of a value with ***", () => {
		// "canary-1" in base64 is "Y2FuYXJ5LTE=".
		expect(hideSecrets("auth: Y2FuYXJ5LTE=", ["canary-1"])).toBe("auth: ***=");
		expect(hideSecrets("auth: Y2FuYXJ5LTE", ["canary-1"])).toBe("auth: ***");
	});

	it("does not hide a value of 3 characters, because it hides common words", () => {
		expect(hideSecrets("abc is set", ["abc"])).toBe("abc is set");
	});

	it("hides all of a value that contains another value", () => {
		expect(hideSecrets("short: abcd, long: abcdefgh", ["abcd", "abcdefgh"])).toBe("short: ***, long: ***");
		expect(hideSecrets("long: abcdefgh", ["abcdefgh", "abcd"])).toBe("long: ***");
	});

	it("reads a value with special characters as text, not as a pattern", () => {
		expect(hideSecrets("x a.b*c+d$ y a1b2c3d4", ["a.b*c+d$"])).toBe("x *** y a1b2c3d4");
	});

	it("returns the text as it is with no values", () => {
		expect(hideSecrets("nothing here", [])).toBe("nothing here");
	});
});
