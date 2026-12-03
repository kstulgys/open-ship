# Steward instructions

- Before each push, run `bun run typecheck` and `bun run test`. Do not push when one of them fails.
- These checks need Bun 1.4.5, and the Sandbox can be without it. When `bun --version` does not print `1.4.5`, install Bun first:
  - `curl -fsSL https://bun.sh/install | bash -s bun-v1.4.5`, then add `~/.bun/bin` to `PATH`. The script needs `unzip`.
  - With no `unzip`, use mise: `curl https://mise.run | sh`, then `~/.local/bin/mise use -g bun@1.4.5`, then add `~/.local/share/mise/shims` to `PATH`.
  - Then run `bun install --frozen-lockfile`.
- Write commit messages in plain Simplified Technical English: active voice, at most 20 words in one sentence.
- Change only the files that the fix needs.
