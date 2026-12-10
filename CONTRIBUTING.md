# Contributing Guidelines

_Pull requests, bug reports, and all other forms of contribution are welcomed and highly encouraged!_ :octocat:

### Contents

- [Code of Conduct](#book-code-of-conduct)
- [Asking Questions](#bulb-asking-questions)
- [How can I Contribute?](#inbox_tray-how-can-i-contribute)
- [Working on the code](#hammer-working-on-the-code)
- [Changing what genffi accepts or emits](#scroll-changing-what-genffi-accepts-or-emits)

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

1. Run all check commands before submitting the PR (`type:check`, `lint:check`, `test:coverage`
   and `spell:check`)
2. Always leverage the `cz` command to create a commit. We heavily rely on this for automatic
   releases.

## :hammer: Working on the code

Requires Node >= 22.18. A Go toolchain, `make`, a C compiler and a JDK are optional — the
suites that need them skip when they are absent.

```bash
npm run build               # tsdown: ESM bundle + rolled-up d.ts
npm test                    # vitest; needs a build first, the examples import its types
npm run test:coverage       # what CI runs
node --run test:compilers   # the suites that compile and run generated code
npm run type:check          # tsc --noEmit
npm run lint                # oxlint --fix, then oxfmt (writes)
npm run lint:check          # oxlint --type-aware + oxfmt --check (CI, read-only)
npm run spell:check         # cspell
npm run snap                # update snapshots
npm run cz                  # an interactive, conforming commit message
```

Set **`JAVA_HOME`** before concluding the Java side is covered: with a JDK installed but not
exported there is no `javac` on `PATH`, so all three Java suites skip silently and `npm test`
still reports green. `node --run test:compilers` needs `JAVA_HOME` (or `javac` on `PATH`) plus
`go`, `make` and `cc`; CI installs all of them and sets `GENFFI_REQUIRE_COMPILERS=1`, which
turns each skip into a failure.

### Repository layout

```
src/
  index.ts            # generate(cfg) entrypoint + the public config types
  cli.ts, config.ts   # the CLI and its TypeScript config loading
  common/             # the type model (api.ts), type mapping (lang.ts, c.ts), input
                      #   validation (validate.ts), C exports (exports.ts), io, banners
  json-schema/        # JSON Schema extraction (GenModel)
  go/                 # model, api, cgo wrapper, stubs, Makefile, Go type mapping
  java/               # model records, the FFM binding, Java type mapping
  js/                 # Ajv validators, the Node binding, Node type mapping
docs/guide/           # the consumer contract
docs/design/          # architecture, decisions, invariants, test strategy
examples/             # five runnable definitions files, one story each
```

[`docs/design/overview.md`](./docs/design/overview.md) is the annotated version of that tree,
with the pipeline it implements.

### Linting and formatting

Both are [oxc](https://oxc.rs): `oxlint` (`.oxlintrc.json`) and `oxfmt` (`.oxfmtrc.json`).
Markdown is formatted too, so `lint:check` fails on a table that is not aligned. `lint:check`
additionally runs oxlint's **type-aware** rules via `oxlint-tsgolint`, which catch things a
syntax-only linter cannot; those findings are warnings and do not fail the build.

`npm run build` also flags dependencies that are declared and never imported. In CI it packs the
tarball, validates it with [publint](https://publint.dev) and
[attw](https://arethetypeswrong.github.io), then installs it into an empty directory and runs one
real `generate()` from it.

### Git hooks

[lefthook](https://lefthook.dev) installs itself via the `prepare` script on `npm install`;
`lefthook.yml` holds the config.

| Hook         | Jobs                                 | Time  |
| ------------ | ------------------------------------ | ----- |
| `pre-commit` | oxlint, oxfmt `--check`, tsc, cspell | ~1.3s |
| `commit-msg` | commitlint                           | ~0.5s |
| `pre-push`   | vitest, build                        | ~3.9s |

Commit messages must be [conventional commits](https://www.conventionalcommits.org)
(`.commitlintrc.json`). `semantic-release` derives the version bump and the changelog from them,
so a malformed subject means a wrong release or no release at all.

The hooks **check but never rewrite** your staged files — a failure tells you to run
`npm run lint` and re-stage, so a commit always contains exactly what you staged. Note that
lefthook hides unstaged changes while hooks run, so the checks see only what is being committed:
because `tsc` and `cspell` are whole-project, a partial commit that stages only some files of a
larger change can legitimately fail even though your editor looks clean. Stage the rest, or skip
with `LEFTHOOK=0 git commit`.

## :scroll: Changing what genffi accepts or emits

[`docs/guide/`](./docs/guide) is the normative contract for the input side, and
[`docs/design/`](./docs/design) is where the reasoning lives. Which one you update depends on
what you changed:

| You changed…                                   | Update                                                  |
| ---------------------------------------------- | ------------------------------------------------------- |
| what genffi accepts, or what a tag emits       | the relevant [`docs/guide/`](./docs/guide) document     |
| why it works that way                          | [`design/decisions.md`](./docs/design/decisions.md)     |
| something a future change could silently break | [`design/invariants.md`](./docs/design/invariants.md)   |
| which source or test backs a documented rule   | [`design/enforcement.md`](./docs/design/enforcement.md) |
| the test strategy, or a fixture convention     | [`design/testing.md`](./docs/design/testing.md)         |

[`design/enforcement.md`](./docs/design/enforcement.md) is the map from each documented rule to
the source that implements it and the test that pins it — start there to find out what else your
change has to move.

### Adding a diagnostic

- Append the next free code in its family. Codes are **never reused**, so a code cited in a
  changelog or an issue keeps meaning what it meant. Retire one rather than repurposing it.
- The message is a full sentence: what is wrong, then — after an em dash — what to do about it.
  Name the identifier the reader has to go and find.
- Add a fixture to `src/common/__tests__/bad-*.fixtures.ts` and assert the **code**, not the
  message text, so the wording stays free to improve.
- Add a row to [`docs/guide/validation.md`](./docs/guide/validation.md), and one to
  [`docs/design/enforcement.md`](./docs/design/enforcement.md).
- Check the examples still pass — they all run with `strict: true`, so a mis-calibrated rule
  fails immediately:

  ```bash
  npm run example && npm run example:command && npm run example:fold \
    && npm run example:data && npm run example:callback
  ```

### If you change a code generator

Run `npm run example:fold`: the output of that example is committed, and a test fails if it
drifts. Commit the regenerated files with your change.

A new shape that crosses the FFI belongs in `src/__tests__/ffm.fixtures.ts` and in the `Main` program embedded in
`src/__tests__/ffm-build.test.ts`,
and a new basic type or field shape in the `cases` list of `src/__tests__/go-build.test.ts` —
not only in a snapshot, which cannot see a plausible-looking emitter bug. See
[`design/testing.md`](./docs/design/testing.md).

---

`TODO.md` is a local working backlog and is deliberately not tracked; the consumer-facing subset
lives in [`docs/guide/known-limitations.md`](./docs/guide/known-limitations.md), and the rules a
change can break are in [`docs/design/invariants.md`](./docs/design/invariants.md).
