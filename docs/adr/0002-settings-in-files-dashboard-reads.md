# Settings live in files; the dashboard only reads

The Operator sets credentials, Model roles and connected Repos in the Instance config file. Each Repo sets its Agent behavior in a Repo config file that Open Ship reads from the base branch. The web dashboard shows Runs, Findings and Spend, and it cannot change settings. Settings then go through code review and git history, and the dashboard needs no roles or settings store. A team that wants a settings UI later can add one that writes the same files.
