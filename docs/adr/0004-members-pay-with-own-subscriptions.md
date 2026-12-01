# Members pay with their own subscriptions, connected on the dashboard

An Instance can let each Member connect their own model subscription on the dashboard, and the Runs that a Member causes then pay with it. Without this, one Operator sign-in pays for the whole team. That puts the team's load on one consumer plan and breaks its terms more clearly than one person's use of their own plan. This changes two earlier decisions. ADR 0001 deferred per-developer Credentials: they now exist inside one Instance for one team, keyed by GitHub login, with the Instance Credential as fallback, and still with no user accounts other than the dashboard GitHub sign-in. ADR 0002 kept the dashboard read-only: it now has exactly one kind of write, a Member's connect and disconnect of their own Personal sign-in, behind a CSRF check. Every other setting stays in files.

Amended 2026-11-25: commit f305b89 added the option `personal_sign_ins.fallback: none`. With it, a Run that no Personal sign-in pays for makes no model call. The default stays `instance`.

Amended 2026-12-01: the option `personal_sign_ins.fallback: payer` with `personal_sign_ins.fallback_payer: <login>` reverses the rejection of "one plan pays for everyone", but only when the Operator names one Member on purpose. The Personal sign-in of that Member, the Fallback Payer, pays for each Run that no other working Personal sign-in pays for. A Member with a working Personal sign-in still pays for their own Runs. The risk to the terms of the plan is the choice of the Operator and the Fallback Payer. The default fallback stays `instance`.

Amended 2026-11-29 by [ADR 0008](0008-control-plane-gives-tokens-sandboxes-and-sign-in.md): the dashboard sign-in can come from a trusted proxy in place of GitHub OAuth. Personal sign-ins and the CSRF check still work with it.

## Considered Options

- Keep the CLI `login` for the Operator and add a dashboard page for the same shared sign-in. Smaller, but one plan still pays for everyone.
- A command-line connect for each Member. Members have no shell on the Instance host.
- Import the sign-in from pi or Codex CLI. Codex refresh tokens rotate, so the two programs break each other.
