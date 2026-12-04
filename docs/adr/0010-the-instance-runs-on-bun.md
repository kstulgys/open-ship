# The Instance runs on Bun

Open Ship runs on Bun. Bun runs the Instance, installs the packages and runs the scripts. It does this on a contributor's machine, in local CI and in the image. Node is no longer supported, so the code runs only on Bun, where its tests run. The image starts from `oven/bun:1.4.5-slim`, `packageManager` is `bun@1.4.5`, and `@types/bun` is `1.4.5`. So the image and `packageManager` pin the patch version `1.4.5`, and `engines.bun` sets the floor `>=1.4.5`. We pin the patch version so that the image runs the Bun that the tests ran on. A version bump changes all four together, and `test/bun-runtime.test.ts` fails when they differ. This amends [ADR 0001](0001-one-instance-per-team-on-sqlite.md), which said "one Node process".

The code keeps the `node:*` APIs, which Bun supports. The HTTP server and the WebSocket upgrade of the live Run view stay as they were. The Spend ledger and the SQLite storage of pi-durable also stay as they were. Code that starts a JavaScript child process uses `process.execPath` and never starts `node` by name. Vitest stays the test runner and runs under Bun (`bun run test`). A preload in `bunfig.toml` stops `bun test` with a message that names `bun run test`. The image keeps its contract. It serves on port 3000 and runs as the `bun` user (uid 1000). It writes only to `/data`, and it reads `OPEN_SHIP_CONFIG` and `OPEN_SHIP_CONFIG_YAML`. The `node` user of the Node image also had uid 1000. So a data volume of the Node image works with no migration.

We measured these facts on 2026-12-03 with Bun 1.4.5. The two durations (35 s and 252 s) come from the same local computer. Compare them only with each other. On a cloud sandbox with 4 vCPU and 8 GB of memory, the whole suite under Bun takes 140 to 170 s.

- `bun src/cli.ts` starts the CLI. `node:sqlite` works under Bun, and the SQLite storage of pi-durable reaches it through chord.
- `env -i bun -e '<script with require("node:net")>'` works. This is the command of the pi-env bridge of the remote Sandbox backends.
- Vitest under Bun (`bun --bun vitest run`): 1216 tests passed and 1 failed, in 35 s. The Pull requests page showed `Steward: Failed` where the test expected `Steward: Running`. The test failed in 2 of 3 runs under Bun and in 0 of 2 runs under Node. Bun ends a Steward round sooner than Node, so the page read often came after the round. The test now holds the round while it reads the page.
- `bun test` (Bun's own runner): 12 tests failed and 6 had errors, in 252 s.
- `oven/bun:1.4.5-slim` is Debian 13 (trixie). Its `bun` user has uid 1000.
- `@fly/sprites` declares `engines.node >=24`, which is why the image was on Node 24. The Sprites contract test under Bun shows that the SDK works on Bun.

## Considered Options

- Bun as the package manager only, with Node to run the Instance. A contributor then needs Node and Bun, and the image still starts from a Node image.
- Bun with `bun test` in place of Vitest. It failed 12 tests and had 6 errors. It took 252 s, where Vitest under Bun took 35 s. Each failing test would need a change, and the move gives no behaviour that a contributor sees.
- Bun with the Bun-native APIs (`Bun.serve`, `bun:sqlite`, `Bun.spawn`, `Bun.file`). It rewrites the HTTP server, the WebSocket upgrade, the Spend ledger and the storage of pi-durable. The `node:*` APIs already work on Bun.
- Node and Bun, both supported. The tests would then run on both, or code would run on one of them with no test.
