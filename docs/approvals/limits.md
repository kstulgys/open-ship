# Policy limits

Open Ship refuses a Policy past one of these limits, with an error that names the limit. They are the limits of Claude Ship.

| What | At most |
|---|---|
| Size of the Policy file | 448 KiB |
| Rules in a Policy | 512 |
| Path patterns in a Rule | 256 |
| Characters in a `purpose` | 1,000 |
| Seats that one `seats` value asks for | 16 |
| `{count, from}` sets in one `seats` value | 8 |
| Entries in a People list | 1,024 |
| Teams in a People list | 10 |
| Locals in a Policy | 512 |
| Names in one `use` | 8 |
| Classifier runs that a Policy asks for | 32 |
| Overrides in a Policy | 128 |
| Custom Classifiers that a Policy reads | 16 |
| Policy files that hold the changed files of one pull request (the root Policy and the Nested Policies) | 1,024 |
| Size of those Policy files together | 8 MiB |

For a pull request that changes a Policy, the two Policy file limits also count the changed Policies and the Nested Policies below them at the head commit. For a change to the root Policy, that is each Policy file of the Repo.

## Large pull requests and shared head commits

- A pull request with 2,000 or more changed files fails the Check with the title "Change too large to evaluate". Open Ship does not read its diff and does not approve it.
- A pull request with more than 250 commits fails the Check with the title "Too many commits to tell who wrote it" when a Seat that applies excludes the authors (`!pr/authors`), the Seat that protected files add included. GitHub lists the authors of 250 commits at most, so Open Ship does not guess who wrote the rest.
- When another open pull request in the Repo has the same head commit, the Check is neutral with the title "Withheld: another open pull request has the same head commit", and Open Ship does not approve. An approval of a commit would count for each of those pull requests. The title is the same in Observe mode. When one of the pull requests closes or gets a new head commit, Open Ship evaluates the others again.

In Observe mode the first two titles start with "(observe mode)" and the Check ends neutral.
