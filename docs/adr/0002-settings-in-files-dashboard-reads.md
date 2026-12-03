# Settings live in files; the dashboard only reads

The Operator sets credentials, Model roles and connected Repos in the Instance config file. Each Repo sets its Agent behavior in a Repo config file that Open Ship reads from the base branch. The web dashboard shows Runs, Findings and Spend, and it cannot change settings. Settings then go through code review and git history, and the dashboard needs no roles or settings store. A team that wants a settings UI later can add one that writes the same files.

Superseded in part by ADR 0004 (`docs/adr/0004-members-pay-with-own-subscriptions.md`): the dashboard also takes one kind of write, a Member's connect and disconnect of their own Personal sign-in.

Superseded in part by commit 2313fee (setup page): an Instance in Setup state creates its GitHub App from a web page guarded by the Setup token, and writes the App keys to the data folder and, when it can, to the Instance config file.
