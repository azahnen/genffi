# How genffi is verified

genffi's output is code in four other languages, so "the tests pass" has to mean more than
"the strings match". This document says which suite proves what, which ones need a toolchain,
and where a new shape belongs so that it is actually exercised rather than only snapshotted.

Tests live beside their sources in `__tests__/`, and `vitest.config.ts` includes exactly
`src/**/__tests__/**/*.test.ts` — 32 files at the time of writing.
Run `npm run build` first: the examples import from `build/`, and CI builds before it tests.

```bash
npm test                 # everything; toolchain suites skip if their compiler is absent
npm run test:watch
npm run test:coverage    # v8 coverage — what CI runs
npm run snap             # accept new snapshots
node --run test:compilers   # only the suites that shell out to a compiler
```

---

## Two tiers

**Snapshot and unit suites** build a real `ts.Program` from a fixture, run a generator, and
assert on what came out. They are the bulk of the suite and they are fast, but they can only
see what a human thought to look at: string-comparing a snapshot cannot notice a
plausible-looking emitter bug.

**Toolchain suites** hand the generated code to the compiler that will really consume it, and
five of them then _run_ it. That is where wrong struct offsets, swapped enum ordinals,
truncated payloads and missing mutexes are caught.

| Suite                                  | Needs                 | Does                                                                                                |
| -------------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------- |
| `src/__tests__/go-build.test.ts`       | `go`                  | Compiles the CGo wrapper for every fixture, and **runs** parts of it under `-race`                  |
| `src/__tests__/java-compile.test.ts`   | JDK 17+               | Compiles the Java model, in both the shaded and the unshaded Jackson spelling                       |
| `src/__tests__/ffm-compile.test.ts`    | JDK 22+               | Compiles the FFM binding — the backstop for the arena derivation                                    |
| `src/__tests__/ffm-build.test.ts`      | `go`, `make`, JDK 22+ | Links a real shared library, compiles Java against it, and **executes** the boundary                |
| `src/__tests__/node-build.test.ts`     | `go`, `make`          | Links the same library, generates the Node binding, and **executes** the boundary in a child `node` |
| `src/common/__tests__/clayout.test.ts` | a C compiler          | Checks every computed struct layout against `cc`'s own `sizeof` / `_Alignof` / `offsetof`           |
| `src/js/__tests__/run.test.ts`         | nothing extra         | Executes the emitted `validate.ts` in a child `node`, and asserts an empty stderr                   |

The JDK is found through **`JAVA_HOME`** first and `PATH` second. A machine with a JDK
installed but not exported has no `javac` on `PATH`, so all three Java suites **skip silently**
and `npm test` still reports green — set `JAVA_HOME` before concluding that the Java side is
covered.

Every toolchain suite skips when its compiler is missing, so `npm test` works on a bare
machine. CI installs all of them and sets **`GENFFI_REQUIRE_COMPILERS=1`**, which turns each
skip into a failing assertion — that is what the six otherwise-mysterious "should find a Go
toolchain" style tests are for.

---

## What each suite is the only thing that can catch

### `ffm-build.test.ts` — the only test that runs the boundary

It generates both sides from [`ffm.fixtures.ts`](../../src/__tests__/ffm.fixtures.ts), builds
through the **emitted `Makefile`** rather than around it, compiles the Java binding against
the result, and runs a program that round-trips every supported shape: every scalar width, a
`byte[]` with NUL bytes in the middle, an enum both ways, a struct the C compiler pads twice,
an array of structs, `@optional` and `@throws` on both branches, a two-level fold chain, and a
closed handle throwing in Java rather than reaching Go.

Three timing rules are pinned here and nowhere else:

- `close()` waits for the listener's backlog, so nothing emitted before it is dropped;
- a `@scoped` **async** method releases its registration on the future rather than on the
  call, so `join()` returning implies every callback has been delivered — swap it back to
  try-with-resources and this fails with the ticks empty;
- a two-way listener may call back into the library, which is the assertion that would **hang**
  rather than fail if the `genffi-answer` pool were removed.

A new shape that crosses the FFI belongs in `ffm.fixtures.ts` **and in the `Main` program embedded in `ffm-build.test.ts`**, not only
in a snapshot.

### `node-build.test.ts` — the boundary from Node

The same fixture, the same Go implementation and the same library, built through the same
`Makefile`, with the generated Node binding loaded into a child `node` whose `main.ts` round-trips
every shape `ffm-build` does. koffi is linked into the run directory rather than installed,
and the binding runs by type stripping, which only works outside `node_modules`. `main.ts` itself
runs by type stripping on Node 24 and later; on Node 22 it is compiled to ES2022 first
(`compileTo`, `runMain`).

What only it can catch is what only a running event loop shows:

- `close()` drains the backlog: the five callbacks `emit` posted are all delivered, in order,
  by the time the promise resolves, with no sleep in between;
- a `@scoped` async call settles only after its ticks have arrived, and does not block before;
- a **nested** two-way `Ask`, answered by a listener that itself calls `Factory.ask`, completes
  rather than hangs, which is what the call worker pool is for;
- the child **exits on its own**. `main.ts` never calls `process.exit`, so a worker left ref'd
  turns into a timeout here rather than a hung consumer;
- SIGINT and SIGTERM still end a process that has the library loaded, with 130 and 143. Without
  the binding's guard the Go runtime swallows both.

Two more runs share the setup:

- the **`GenModel` leg**, from its own fixture (`node-model.fixtures.ts`) and Go implementation
  (`node-model-impl.ts`), built into a second library. It crosses a model in every position:
  a polymorphic `@interface` base both ways, a nested plain type, `@optional`, `@throws`
  including a discriminator Go cannot decode, async, a fold chain, a listener argument and a
  listener answer (plain and `@optional`). A `bigint` above 2^53 is judged on the Go side,
  which echoes it as text, and on the way back, where it has to arrive as the exact `bigint`. It is also the only run of the Go side's model
  `_Return` with an error or an absent answer, which used to decode the empty payload and
  replace the listener's error with "unexpected end of JSON input";
- a run **compiled to JavaScript** (`dist/main.js`, via `compileTo`) with `rewriteRelativeImportExtensions`. The runtime
  names its worker file by its own extension, inside a string no compiler rewrites, so only
  this run reaches `worker.js`.

The child runs with `SIGKILL` as its kill signal and a check-count floor, so a lost guard
cannot hang the suite and a `main.ts` that lost half its assertions cannot pass. Add to both
`Main`s when the fixture grows.

### `go-build.test.ts` — the only test that exercises the generated runtime

Beyond compiling every fixture's wrapper, it writes `handles_test.go` and `futures_test.go`
into the generated `package main` and runs them under `-race`. That is the only thing that can
see a missing `handles_mu` / `futures_mu`, and the only caller of `Future_Poll`, `Future_Free`
and `Future_Count` anywhere — no binding binds them, because Java drains `Ffi_WaitAny` instead.

One constraint to know when adding to those files: **a `_test.go` may not `import "C"`**, so a
`C.int` parameter can be passed as an untyped constant but never named. That is why the
`Ffi_WaitAny` cases read `Ffi_WaitAny(20)`.

It is also where the JSON boundary is really run: `model-type.fixtures.ts`'s `json_test.go`
pushes a discriminated union through the exported function and back.

### `clayout.test.ts` — the layouts, against the real compiler

It compiles the same typedefs the wrapper emits and compares every `sizeof`, `_Alignof` and
`offsetof` against what the generator computed, so a padding change is caught here before it
reaches `ffm-build`.

### `generate.test.ts` — the tree-wide policies

The banner on every `.go` file of a full run, the scaffold rules from both directions (an
edited body stays `skipped`, a moved definition comes back `drifted`), and the stage order —
its `a source that does not typecheck` block fails if `analyzeSource` moves back below
`generateJsonSchema`.

### `examples.test.ts` — the committed example

`examples/gen-fold/` is checked in because the documentation links into it, so a drift gate
fails the build when it stops matching what `fold-model.ts` produces. Run
`npm run example:fold` and commit the result.

---

## Fixture conventions

- **`*.fixtures.ts` naming is load-bearing.** It is what keeps fixture files out of the
  `src/**/__tests__/**/*.test.ts` include in `vitest.config.ts`.
- **A new basic type or field shape belongs in the `cases` list of `go-build.test.ts`**, not
  only in a snapshot. That suite found five emitter bugs on its first run, and two shapes added
  later (`nested.fixtures.ts`, `int.fixtures.ts`) turned up two more.
- **Reach for a case by `named("…")`, never by index.** The two tests that pick one used to
  index into the array, and adding a case in the middle silently pointed them at a different
  fixture.
- **A test that deliberately asserts _broken_ output says so in a comment naming the item**, so
  the next person corrects the emitter rather than the assertion. None are left:
  `fold-order.fixtures.ts` was the last one and now asserts correct output.
- **A bad-input rule gets a fixture in `src/common/__tests__/bad-*.fixtures.ts` and asserts the
  diagnostic _code_**, never the message text, so the wording stays free to improve.
- The hand-built API fixtures in `src/__tests__/fixtures.ts` drive the snapshot suites; the
  Jackson stubs in `src/__tests__/jackson.fixtures.ts` exist so the Java suites need no network.

---

## What is still verified by reading

- **The C caller.** No test calls an export from C. The out-parameters and free functions are
  exercised, but only through the Java and Node bindings.
- **The Java `GenModel` leg.** It is compiled, not run: executing it needs a real Jackson on
  the class path and the suite stubs Jackson instead, so `npm test` needs no network. The Go
  half of the same leg _is_ run, in `go-build.test.ts`, which is where a payload measured before
  it was encoded or a discriminator switch decoding into the wrong member would show up. What
  is unverified by execution is the binding's own `json$write` / `json$read`.
- **`Future_Poll` / `Future_Free` / `Future_Count`** are exercised only from Go, because no
  binding binds them.

---

## Type-aware lint

`npm run lint:check` runs oxlint's type-aware rules via `oxlint-tsgolint`, which need real type
information and so catch things a syntax-only linter cannot — it can surface warnings about
values that may stringify to `[object Object]` in generated output. Type-aware findings are
**warnings** and do not fail the build.

`npm run build` additionally flags dependencies that are declared and never imported. In CI it
also validates the packed tarball with [publint](https://publint.dev) and
[attw](https://arethetypeswrong.github.io), build options in `tsdown.config.ts` that run only
there. The separate `build-and-release` step then installs that tarball into an empty directory
and runs one real `generate()` from it — see
[invariants § Toolchain and packaging](invariants.md#toolchain-and-packaging) for the two traps
in that step.
