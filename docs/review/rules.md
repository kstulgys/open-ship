# Review rules for Open Ship

- Use the terms of GLOSSARY.md in a Finding. Report a new name for a thing that the glossary already names.
- A change to how Open Ship behaves must change the docs (README.md or the pages in docs/) in the same pull request. Report a change that does not.
- A test must use the fake Forge. A test of the GitHub Forge itself can use a fake GitHub API instead. Only test/github-contract.test.ts may call real GitHub.
- Rate a missing test for a changed behaviour as Important.
