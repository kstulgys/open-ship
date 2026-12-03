# The Instance runs on Bun

Open Ship runs on Bun. Bun is the runtime of the Instance, the package manager and the script runner, on a contributor's machine, in local CI and in the image. Node is no longer supported, so the code runs on the one runtime that its tests check. The image starts from `oven/bun:1.4.5-slim`, `packageManager` is `bun@1.4.5`, and `@types/bun` is `1.4.5`. The patch version is pinned because a minor release of Bun changes behaviour more than a major release of Node does. A version bump changes all three together, and `test/bun-runtime.test.ts` fails when they differ. This amends [ADR 0001](0001-one-instance-per-team-on-sqlite.md), which said "one Node process".

The code keeps the `node:*` APIs, which Bun supports. The HTTP server, the WebSocket upgrade of the live Run view, the spend ledger and the SQLite storage of pi-durable stay as they were. Code that starts a JavaScript child process uses `process.execPath` and never starts `node` by name. Vitest stays the test runner and runs under Bun (`bun run test`). A preload in `bunfig.toml` stops `bun test` with a message that names `bun run test`. The image keeps its contract: it serves on port 3000, runs as the user `bun` (uid 1000, the uid of the `node` user of the Node image), writes only to `/data` and reads `OPEN_SHIP_CONFIG` and `OPEN_SHIP_CONFIG_YAML`. A data volume of the Node image works with no migration.

We measured these facts on 2026-12-03 with Bun 1.4.5:

- `bun src/cli.ts` starts the CLI. `node:sqlite` works under Bun, and the SQLite storage of pi-durable reaches it through chord.
- `env -i bun -e '<script with require("node:net")>'` works. This is the command of the pi-env bridge of the remote Sandbox backends.
- Vitest under Bun (`bun --bun vitest run`): 1216 tests passed and 1 failed, in 35 s. The Pull requests page showed `Steward: Failed` where the test expected `Steward: Running`. The test failed in 2 of 3 runs under Bun and in 0 of 2 runs under Node. Bun ends a Steward round sooner than Node, so the page read often came after the round. The test now holds the round while it reads the page.
- `bun test` (Bun's own runner): 12 tests failed and 6 had errors, in 252 s.
- `oven/bun:1.4.5-slim` is Debian 13 (trixie). Its user `bun` has uid 1000.
- `@fly/sprites` declares `engines.node >=24`, which is why the image was on Node 24. The Sprites contract test under Bun shows that the SDK works on Bun.

## Considered Options

- Bun as the package manager only, with Node as the runtime. A contributor then needs Node and Bun, and the image still starts from a Node image.
- Bun with `bun test` in place of Vitest. It failed 12 tests and had 6 errors, and it took 252 s where Vitest under Bun took 35 s. Each failing test would need a change, and the move gives no behaviour that a contributor sees.
- Bun with the Bun-native APIs (`Bun.serve`, `bun:sqlite`, `Bun.spawn`, `Bun.file`). It rewrites the HTTP server, the WebSocket upgrade, the spend ledger and the storage of pi-durable, and the `node:*` APIs already work on Bun.
- Node and Bun as two supported runtimes. The tests would then run on both, or one runtime would run code that no test checked.
