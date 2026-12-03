// `bun test` loads this file first (see bunfig.toml). Open Ship runs its tests with Vitest under Bun, so this file stops
// Bun's own test runner before it loads a test file.
console.error("Open Ship runs its tests with Vitest. Use `bun run test`, not `bun test`.");
process.exit(1);
