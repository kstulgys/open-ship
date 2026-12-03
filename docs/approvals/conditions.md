# Conditions and overrides

A Rule can have an `if` condition, and a list of `override` entries. The Rule applies only where its paths match and its `if` is true. A file that a Rule covers, where no Rule applies, fails the Check with the title "No rule applies to <path>". Overrides are read from the top, and the first one whose `if` is true is chosen: each Verdict field that it writes (`open_ship`, `seats`, `max_age`) replaces the Rule's.

```yaml
  - purpose: Code needs two people, or one after a clean Review
    paths: ["src/**"]
    verdict: { open_ship: comments, seats: 2 }
    override:
      - if: "pr/files_changed > 50"
        verdict: { open_ship: blocks }
      - if: "open-ship/code_review = pass AND pr/diff_lines <= 200"
        verdict: { seats: 1 }
```

A condition is `true`, `false` or a text. It compares a fact with `=`, `!=`, `<`, `<=`, `>` or `>=`, and joins comparisons with `AND` or `OR`. One level holds only one of the two; use parentheses to mix them. A condition is at most 4,096 characters long, with at most 8 levels of parentheses. A Rule has at most 16 overrides, and a Policy at most 128.

- `pr/files_changed`, `pr/files_added`, `pr/files_removed`, `pr/diff_lines`: counts over the whole pull request. `rule/files_changed`, `rule/files_added`, `rule/files_removed`: counts over the files that the Rule's paths match. A renamed file counts as added at its new path and as removed at its old path. Compare a count with a whole number or with another count.
- `ANY pr/authors`, `ALL pr/authors`: every commit author and the opener. `ANY pr/approved_by`, `ALL pr/approved_by`: the people with write access who approved the head commit; an author or a bot never counts. Compare with `=` or `!=` and a People list entry, or a list in brackets: `ALL pr/authors = [acme/payments, bot:renovate]`. Put an entry that starts with `!` in single quotes. On an empty list, `ANY` and `ALL` are false with `=` and true with `!=`. `pr/approved_by = empty` is true when nobody approved.
- `pr/opened_by`: the person who opened the pull request, compared with a People list entry or a list in brackets.
- `pr/base`: the base branch, compared with a pattern in single quotes or a list of them: `pr/base = 'release/**'`.
- `open-ship/diff`: the built-in Diff Classifier. It compares the diff of the head commit with the diff of the last head commit that Approvals evaluated, and answers `trivial`, `same_intent` or `different`, least first, so all six operators compare: `open-ship/diff <= same_intent`. See [Reuse after a push](reuse.md).
- `open-ship/code_review`: the built-in Classifier. It is `pass` when the Review of the head commit left no Important Finding open, and `fail` otherwise. A condition that reads it starts that Review when none exists, but only where the Repo config allows an Automatic Review: the Repo has a Repo config or the Instance config gives a Default Repo config, its `review.trigger` is not `manual`, and the pull request is not a draft and not from a fork. On a draft or a fork, Open Ship posts the same tip as for an Automatic Review. After `@open-ship review always`, the condition also starts the Review on a draft, on a fork, in a Repo with no Repo config and in a Repo whose `review.trigger` is `manual`, and the person who commented pays for it. Elsewhere the Classifier has no result until a person comments `@open-ship review`. When the Review ends, Open Ship evaluates the Policy again only if a Rule of a usable Policy reads `open-ship/code_review`. A Review counts against the Review Spend limit. At the limit, Open Ship posts the same comment as for an Automatic Review, once per head commit, and the Classifier has no result. A Finding that a person resolved with a Command stops counting only for a Rule whose `findings.resolution` names that person (see [Finding resolution](#finding-resolution)). A call such as `open-ship/code_review(level=deep)` asks for a Review level (see [Classifier inputs](classifiers.md#classifier-inputs)).
- `open-ship/code_review.severity`: the worst Severity of the Findings that are still open, on the scale `none` < `nit` < `important`. Pre-existing Findings do not count. All six operators compare the places on the scale, for example `open-ship/code_review.severity <= nit`. It reads the same Review as `open-ship/code_review`.

Parts that read only facts are evaluated first, so a fact that settles a condition starts no Review. While the Review runs, the Check waits with the title "Waiting on open-ship/code_review", and Open Ship does not approve. The title of a call with input values shows them, for example "Waiting on open-ship/code_review(level=deep)". An override that reads a Review that is still running, or that ended with no result, stops the reading of the overrides: the Rule's own Verdict holds. A Rule whose own `if` needs a Review that ended with no result fails the Check with the title "A classifier had no result".

When a Rule reads a Classifier, Open Ship posts one comment on the pull request that lists each Classifier result and the Policy state, and it edits that comment at each evaluation. When the Check waits on an open Important Finding, and a Steward session runs on the pull request, Open Ship wakes the session to look at the open Important Findings, once per head commit. In the same way, when another answer of a custom Classifier would bring the Check nearer to a pass, Open Ship gives the session the Classifier's question and answer, once per head commit. Another answer brings the Check nearer to a pass when, with that answer, the Check passes where it now does not pass, the Check does not fail where it now fails, or the Check waits on fewer Seats. When that answer makes a Rule read a Classifier that the evaluation did not read, the Seats that hold until that Classifier answers count. Only enforce mode wakes the Steward. A Check that no Finding can change and no Classifier answer can bring nearer to a pass does not wake the Steward. A Check that waits only on people is an example. For example, the answer `low` asks for one Seat, and the answer `high` asks for two. The answer `high` wakes the session, because with the answer `low` the Check waits on fewer Seats. The answer `low` does not wake the session.

## Finding resolution

A person with write access can resolve Findings with no code change: `@open-ship approvals resolve <id> [<id>...]` takes 1 to 8 Finding IDs of the pull request. Open Ship resolves the thread of each Finding and evaluates the Policy again. A Command with more than 8 IDs, a text that is not a Finding ID, or an ID that is no Finding of the pull request resolves nothing, and Open Ship replies with the reason. In a Repo with no Policy, Open Ship resolves the threads and replies once that the resolution changes no Approvals result.

A Finding resolution counts only for a Rule whose `findings.resolution` names the person who resolved the Finding. For that Rule, the Finding no longer counts toward `open-ship/code_review` and `open-ship/code_review.severity`, or toward `repo/<name>.severity` for a Finding of a custom Classifier. A Rule with no `findings.resolution` lets nobody resolve: the thread is resolved, but no answer changes.

```yaml
  - purpose: Code needs two people, or one when no Important Finding is open
    paths: ["src/**"]
    verdict: { open_ship: comments, seats: 2 }
    override:
      - if: "open-ship/code_review = pass"
        verdict: { seats: 1 }
    findings:
      resolution:
        - if: "finding/severity = nit"
          from: [humans]
        - from: [acme/leads]
```

`findings.resolution` is one of these:

- A People list, such as `[acme/leads, "!pr/authors"]`. It applies to every Finding.
- `nobody`: nobody can resolve a Finding for the Rule.
- A map from Classifier names to People lists, such as `{open-ship/code_review: [acme/leads]}`. A Classifier that the map does not name lets nobody resolve its Findings.
- A list of `{if, from}` sets. For each Finding, the first set whose `if` is true gives the People list. The last set has no `if`, and only the last set. The `if` of a set can read `finding/severity`, the Severity of that Finding (`nit` or `important`, on the scale `none` < `nit` < `important`), and the facts of the pull request, but no Classifier. No other condition can read `finding/severity`.
