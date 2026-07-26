# Contributing Guidelines

_Pull requests, bug reports, and all other forms of contribution are welcomed and highly encouraged!_ :octocat:

### Contents

- [Code of Conduct](#book-code-of-conduct)
- [Asking Questions](#bulb-asking-questions)
- [How can I Contribute?](#inbox_tray-how-can-i-contribute)

> **This guide serves to set clear expectations for everyone involved with the project so that we can improve it together while also creating a welcoming space for everyone to participate. Following these guidelines will help ensure a positive experience for contributors and maintainers.**

## :book: Code of Conduct

Please review our [Code of Conduct](./CODE_OF_CONDUCT.md). By participating, you are expected to uphold this code.

## :bulb: Asking Questions

If you have any question that does not relate to a bug or a feature request, please use [GitHub Discussions](https://github.com/azahnen/genffi/discussions) instead of GitHub issues.

## :inbox_tray: How can I Contribute?

**GitHub issues**

If you encounter a problem with this library or if you have a new feature you'd like to see in this project, please create [a new issue](https://github.com/azahnen/genffi/issues/new/choose).

**GitHub Pull requests**

Please leverage the repository's own tools to make sure the code is aligned with our standards:

1. Run all check commands before submitting the PR (`type:check`, `lint:check`, `test:coverage` and `spell:check`)
2. Please commit your changes and run a `setup` command so you can actually check how would the template look like once cleaned up
3. Always leverage the `cz` command to create a commit. We heavily rely on this for automatic releases.

**Changing what genffi accepts or emits**

[`docs/`](./docs) is the normative contract for the input side, and each rule there ends
with an `Enforced by:` line naming the source and the test that pin it. If you change
one of those, update the rule and its test in the same commit.

If you change a code generator, also run `npm run example:fold` — the output of that
example is committed and a test fails if it drifts.

The generated Go and Java are compiled by `node --run test:compilers`, which needs a Go
toolchain and a JDK 17+ (`JAVA_HOME`, or `javac` on `PATH`). Both suites _skip_ when the
toolchain is absent, so `npm test` stays usable without them — CI installs both and sets
`GENFFI_REQUIRE_COMPILERS=1` to turn the skip into a failure.

`TODO.md` is a local working backlog and is deliberately not tracked; the
consumer-facing subset lives in [`docs/known-limitations.md`](./docs/known-limitations.md).
