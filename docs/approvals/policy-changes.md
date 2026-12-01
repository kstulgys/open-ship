# Policy changes

A push to the default branch can add, change or remove a Policy file (the root Policy or a Nested Policy), or a file under `.open-ship/classifiers/`. Each such push starts a Policy change Run for the Repo, so that no open pull request keeps a Check from the old Policy:

1. Open Ship sets the Approvals Check of each open pull request to wait, with the title "Policy changed: not evaluated yet".
2. Open Ship evaluates each of those pull requests again with the new Policy, one at a time. Nobody needs to push or comment.

For example, after a change from `mode: observe` to `mode: enforce`, the neutral Observe mode Checks become Enforce mode results.

A Classifier answer counts again when the head commit and the Classifier definition did not change, so the Classifier does not run again. A Classifier whose definition changed runs again. A push that changes no Policy file and no Classifier definition starts no Policy change Run. When GitHub cannot list all the changed files of a push (2,048 commits or more), Open Ship starts the Run. A redelivered push starts no second Run.

When the push removes the root Policy and the Instance config gives a Default Policy, Open Ship evaluates each open pull request again with the Default Policy (see [A Default Policy for each Repo](../approvals.md#a-default-policy-for-each-repo)). With no Default Policy, Open Ship evaluates nothing: each Approvals Check from before completes neutral with the title "No Policy", and a pull request with no Approvals Check gets none. With `agents.approvals: off`, a push changes no Check.

The GitHub App must subscribe to the **Push** event, which `setup` turns on.
