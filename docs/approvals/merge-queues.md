# Merge queues

A branch with a merge queue tests a merge group commit before it merges: the base branch with the changes of one or more queued pull requests. When branch protection requires the "Open Ship Approvals" Check, the merge group commit needs that Check too. Open Ship posts it there as the Merge queue stamp:

- "Stamped for merge queue" (success) when the Approvals Check of each pull request in Enforce mode passes. A pull request whose Approvals Check is in Observe mode does not count.
- "Not stamped: the Approvals Check of #<n> does not pass" (failure) when one or more of them waits, fails or has no Approvals Check. The title names up to five of them, such as `#12, #14 and #15`. The Check summary lists each pull request with the title of its Approvals Check.
- "Not stamped: no pull request found in this merge group" (failure) when Open Ship finds no pull request in the merge group and the root Policy is in Enforce mode.
- "(observe mode) Stamped for merge queue" (neutral) when no pull request in the merge group is in Enforce mode. A merge group with no pull request gets it when the root Policy is in Observe mode.

A merge group holds the pull request it names and each pull request ahead of it in the queue. Open Ship reads the queue to find them, so the app needs the merge queues read permission. A Repo with no Policy gets no stamp.

A GitHub App made before Open Ship posted the Merge queue stamp must get two changes in the app settings (Permissions & events): set **Merge queues** to read, and subscribe to the **Merge group** event. Then accept the new permission on each installation. Without them, Open Ship gets no `merge_group` event, and a merge queue waits for the "Open Ship Approvals" Check on each merge group commit until it times out.
