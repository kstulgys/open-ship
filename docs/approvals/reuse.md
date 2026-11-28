# Reuse after a push

A push gives the pull request a new head commit, and only approvals of the head commit count. `reuse` on a Rule keeps approvals and Classifier answers of the earlier head commit when its condition is true. The earlier head commit is the last head commit that Approvals evaluated.

```yaml
  - purpose: Code needs two people; a rebase keeps their approvals
    paths: ["src/**"]
    verdict: { open_ship: approves, seats: 2 }
    reuse:
      seats: "open-ship/diff <= same_intent"
      repo/change_risk: "open-ship/diff = trivial"
```

- `seats: <condition>`: the approvals that counted on the earlier head commit fill the Rule's Seats again. This includes `@open-ship approve` comments and approvals that the earlier push kept.
- `<classifier>: <condition>`: the answer of `open-ship/code_review` or `repo/<name>` on the earlier head commit counts again, and the Classifier does not run. A changed Classifier definition keeps no answer.
- A condition with no key, such as `reuse: "open-ship/diff = trivial"`, keeps both the approvals and the answers of every Classifier that the Rule reads.
- `reuse: false` keeps nothing.

`open-ship/diff` answers `trivial` when the new diff adds and removes the same lines as the earlier one, for example after a clean rebase. This needs no model call. Otherwise the `classifier` Model role compares the two diffs and answers `same_intent` (the same change, for example a rebase that fixed a conflict) or `different`. This Diff Classifier run counts against the Approvals Spend limit, as a custom Classifier run does, and its answer shows in the Check summary. On the first head commit that Approvals evaluates there is nothing to compare, and the answer is `different`. An earlier diff longer than 200,000 characters is not kept, and the answer is `different` unless the lines are the same.

A `reuse` condition with no answer keeps nothing: at the Approvals Spend limit, or when the Diff Classifier run has no result, the approvals of the earlier head commit do not count. While the Diff Classifier runs, the Check waits with the title "Waiting on open-ship/diff". A dismissed approval is never kept, and neither is an approval that the same person replaced with a later review.

An override can have `reuse` too, in the same forms as a Rule: `seats: <condition>`, `<classifier>: <condition>`, a condition with no key (both), `false`, or `unset`, which removes the Rule's `reuse`. The override's `reuse` replaces the Rule's key by key: each key that it writes wins, and the Rule's other keys still hold. `false` and `unset` keep nothing. Its Classifier keys keep the answers that the override's own `if` reads, because Open Ship reads that condition to choose the override. Its `seats` key keeps approvals when the override is chosen. An override can have `reuse` and no `verdict`.

Open Ship's own approving review follows `reuse` too. After a push, Open Ship keeps its approval of the earlier head commit when the Policy still lets it approve and each Rule that applies keeps its approvals. While a `reuse` condition waits on the Diff Classifier, Open Ship neither keeps nor dismisses its approval. After a push that is not kept, Open Ship dismisses its approval.

## How old a result may be

`max_age` in a `verdict` (of a Rule or of an override) limits how old an approval or a Classifier answer may be. It is a whole number and one unit, `s`, `m`, `h` or `d`, from `1m` to `83d`: for example `24h` or `7d`. Of the Verdicts that apply, the shortest `max_age` wins. The age counts from the time of each approval (a review or `@open-ship approve`) and of each Classifier answer: for `open-ship/code_review`, the time when the Review completed, and for `open-ship/diff`, the time when the Diff Classifier answered. The opener's own Seat does not get old, and neither does a `trivial` answer of `open-ship/diff`, which needs no model. A Review or an answer that Open Ship stored before it recorded these times does not get old either.

```yaml
  - purpose: Infrastructure needs a fresh approval
    paths: ["infra/**"]
    verdict: { open_ship: comments, seats: 1, max_age: 1d }
```

An approval or an answer older than `max_age` stops counting. When that changes the result, the Check fails with the title "Results are older than the policy allows", its summary names the old results, and Open Ship takes back its own approval. Open Ship evaluates the Policy again when the next result gets too old, with no event needed. A new approval counts again, and `@open-ship approvals rerun` gets new Classifier answers. Open Ship does not run a Classifier again by itself.

On a pull request from a fork, no Classifier answer counts, `open-ship/code_review` included, until a person with write access vouches for the head commit with `@open-ship approvals rerun <full sha>`. Until then the Check waits with the title "Waiting on a maintainer to vouch for this commit", and no custom Classifier runs.
