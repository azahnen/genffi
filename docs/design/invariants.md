# Invariants

Rules the implementation holds that are **not** visible from the code that depends on
them. Each one is something a plausible-looking change can break, together with what
catches it if you do.

This is the maintainer's counterpart to [`docs/guide/`](../guide): the guide says what
genffi accepts and emits, [decisions](decisions.md) says why that shape was chosen, and
this document says what has to stay true for it to keep working.

Every entry is written the same way: the rule, why it holds, and what fails if it stops
holding. If an entry names no test, it is a rule nothing currently pins — treat that as a
gap rather than as permission.

---

## Extraction and type mapping

### Signatures are read through the checker, never off the printed type

`parseFunction` (`src/common/api.ts`) uses `getSignaturesOfType` and prints each parameter
and the return type on its own. `checkType` (`src/common/validate.ts`) is then the only
thing deciding what may cross: its punctuation rule (`[()|\s{}]`) is what catches a
function-typed parameter, a union and an inline object type, and it runs _after_ the promise
and generic rules so those keep their own diagnostics.

A regex over the whole printed type — which is what this replaced — does not merely miss
shapes, it **corrupts** them: a parameter group that stops at the first `)` reads a
function-typed parameter's own return type as the method's, and a return group that stops at
the first space turns `string | undefined` into `string` with the optionality gone. What
reaches the emitters is then a plausible wrong type.

Every row of [api-contract §2](../guide/api-contract.md#2-method-signatures) is pinned by
`signatures.fixtures.ts`, including that each one is _reported_.

### One type mapping per target language, and it lives with its emitter

`src/common/c.ts`, `src/go/lang.ts`, `src/java/lang.ts`, all reached through `typeToLang`.
The failure mode of a second mapping is not duplication but **disagreement**: three dead
sketches in `src/common/api.ts` (`_toC`, `toCType`, `_toJavaType`) each answered the same
question differently — `bool` vs `short` for a boolean, `long long int` vs `longlong` — so
whichever one a future caller happened to reach decided whether the emitted code compiled.

A new mapping belongs in the existing per-language module, not beside its caller.

### `toModel` runs ahead of the capitalized-name fall-through

Every type mapping routes a [`GenModel` type](../guide/api-contract.md#model-types) through
`toModel` **before** `toCustom`, which would otherwise emit `C.GenModel.Command.Base`. A
target with no `toModel` throws rather than falling through.

### A model type is recorded under its fully-qualified name

`typeNameOf` (`src/common/api.ts`) goes through `getFullyQualifiedName`, because
`tc.typeToString` prints a namespaced alias under its **short** name — which makes
`GenModel.Command.Base` indistinguishable from a `GenApi` struct called `Base`. One crosses
as JSON, the other by value, so the distinction cannot be lost.

### A `GenApi` enum has two Go shapes, and three emitters have to agree on which

`isStringEnum` (`src/common/api.ts`) decides: every member carrying a string value →
`type E string` holding the member names; any valueless member → `type E int` holding the
ordinals. `enumToGo` declares the type, `enumMapper` converts through it, and either one
alone produces Go that does not compile.

That was live for as long as every fixture happened to be written `RAW = "RAW"`.
`enum-int.fixtures.ts` is the compiled shape. C and Java receive ordinals either way and
need no branch.

### The listener tag cannot be spelled `@callback`

TypeScript parses `@callback` as a `JSDocCallbackTag` — a type _declaration_ in JavaScript —
and drops it from `symbol.getJsDocTags()` entirely, so the interface reads back as untagged
and is reported as **API005** with nothing pointing at the tag that was written. Measured
with a throwaway probe over `getJsDocTags`: `@listener` comes back as `[{name: "listener"}]`
and `@callback` as `[]`.

The internal field stays `callback` and the C ABI stays `Callback_*`, because a _listener_ is
what you register and a _callback_ is one invocation of it. The distinction is
[documented](../guide/callbacks.md) and is worth keeping.

---

## Generated code shapes

### Every walk that records or reads a `@fold` chain goes through `foldOrder`

`foldOrder` (`src/common/lang.ts`) orders producers before the interfaces they produce.
Three walks depend on it: `bridgeToLang` via `src/go/cgo.ts`, `exportsOf` for the Java
target, and `validateFolds` — which decides _which_ producer FOLD001 reports, so a walk in a
different order reports the wrong one.

A new target that walks `api.interfaces` itself and touches folds has to opt in. The shape
that catches one that does not is `fold-order.fixtures.ts` (a fold declared above its
producer), which is in `go-build.test.ts`'s `cases` and in `exports.test.ts`'s `sources`.

### Every struct field crosses the boundary by value

That is what `structToC` declares, so `structMapper` marshals every property with
`propFromGo` — custom types included. There is no address-of variant: `&C<Type>(…)` is not
valid Go and the C field is not a pointer, so there is no shape it would fit.
`nested.fixtures.ts` is what compiles it.

### A `GenModel` type in a `GenApi` signature is where the two passes meet

Everything about it follows from crossing as JSON rather than as a C declaration, and four
things are load-bearing:

1. It is recorded under its **fully-qualified** name (see above).
2. Every type mapping routes it through `toModel` ahead of `toCustom` (see above).
3. **The decode is two-valued**, so it cannot be a `paramOut` expression — `paramPre` binds
   `<name>_value` and `<name>_err` ahead of the call, and a fold producer's prologue
   accumulates in `special.folded[…].pre` because the chain is replayed inside every export
   below it.
4. **`*clen` measures the encoding**, so `Marshal<T>` runs before it. `Marshal<Base>(nil)`
   returns nil, so a failed `@throws` call falls through the existing `body2` shape
   untouched.

`model-type.fixtures.ts` is in `go-build.test.ts`'s `cases`, and its `json_test.go` is the
only thing that _runs_ the JSON boundary.

### A callback argument crosses the way a return value does

No envelope struct and no JSON: `<Iface>_<Method>_Args` writes each argument through an
out-parameter under the mapping its own type already has, so `typeToC`, `valueToCgoReturn`,
`structToC`/`clayout`, `fromC` and `releaseReturn` are all reused unchanged and
[memory-ownership](../guide/memory-ownership.md) needed no new rule — only a new place
values arrive.

The consequence to keep in mind: a new basic type or a new marshaling shape has to work in
**three** directions now, and `src/go/__tests__/callback.fixtures.ts` is where the third one
is pinned. Order is load-bearing in the Java dispatch — allocate, invoke, **then** read;
reading first compiles and hands the listener zeroed memory.

### The Java wrapper's `try` block is derived from the method body it wraps

`tryOpen` (`src/java/api.ts`) opens `Arena.ofConfined()` only if the body it was handed
mentions `arena` — the same trick `generateClib` uses for the Go import list. Re-deriving
the condition from the `CExport` instead would let the two disagree: an unused arena is only
waste, but a missing one does not compile.

`ffm-compile.test.ts` is the backstop, and `ffm-build.test.ts` runs the arena-less shapes
(scalar calls, an `_Await` with no out-parameters, a closer).

### The Java fold class reserves one name that appears nowhere in the source

The root handle's field, `firstLetterToLowerCase(<HandleType>)`. FOLD004 checks declared
chain parameters against it, but **only when `java.api` or `ts.api` is configured**, because Go calls
that parameter `handle` and a Go-only build has no such collision. `Shadow` in
`bad-fold.fixtures.ts` is the shape.

### Two identifiers are reserved only inside a `@listener`

`inv` and `args`, because they are locals of the generated arguments accessor and are in
scope nowhere else. `args` is an ordinary parameter name on an ordinary method, so reserving
it globally would report a collision that cannot happen. The proxy's receiver is
deliberately `recv`, which `reservedNames` already claims for the async closure, so it needed
no third list.

### The two consumer-specific names are configuration, each with a default that keeps the old behavior

`go.cgo.factory` (`NewInit`) and `java.jacksonPkg` (`com.fasterxml.jackson`). The second is
the exception that made the rule: its default was one project's shading prefix, which nobody
else could compile. A new hard-coded name in an emitter is the same mistake.
`java-compile.test.ts` compiles the shaded and unshaded spellings side by side, so the import
really comes from the config and not from a default.

### genffi's own schema annotations are registered on Ajv _without_ a `type`

`addKeyword({type: "boolean"})` declares which **data** the keyword applies to, not the type
of the value it carries — so declaring `interface` as boolean made ajv warn
`missing type "boolean" for keyword "interface" (strictTypes)` when it compiled an object
schema wearing one, on every import of the generated validator. `metaSchema` is the field
that describes the value, but several identical ones collide on registration. Pinned by
`src/js/__tests__/run.test.ts`, which asserts an empty stderr.

---

## The generated runtime

### Callbacks and async have one drain thread each, and merging them is a deadlock

`Ffi_WaitAny` (futures) and `Callback_Next` (upcalls) are the same shape — a generic
blocking-wait export drained by one daemon thread — so one Go-side select serving both looks
like the obvious economy. It is not: a listener runs **inline** on `genffi-upcall` and a
listener is consumer code, so one that awaits a future would be blocking the very thread
that has to notice the completion.

[callbacks §6](../guide/callbacks.md#6-delivery-in-java) promises a slow listener cannot
deadlock anything, and that promise is only true while the two drains are independent. The
same rule is why `pending$` hands the collection to `genffi-collect` rather than running it
on `genffi-await`: completing a `CompletableFuture` runs the caller's dependents, and
`thenApply(v -> other.join())` would wedge the drain. See
[decisions](decisions.md#one-drain-per-concern).

### A completion can beat its own registration, and the map is the rendezvous

`_Start` returns an id, and only then does `pending$` record how to collect it — but a short
operation is often finished before that, so `Ffi_WaitAny` may report an id with nothing yet
to hand it to. `PENDING` holds either the collection or the `READY` sentinel, whichever
arrived first, and one atomic map operation on each side means exactly one of them
dispatches.

Dropping the unmatched report instead is a future that never completes: each id is reported
**once** (`handed` on the Go side, which is what stops one operation reaching two
collectors), so nothing would come back for it.

### Unregistering a listener waits, and that wait is load-bearing

The queue is asynchronous, so "the call returned" does not mean "its callbacks were
delivered". `Callback_Unregister` therefore stops accepting new invocations and then blocks
until the listener's backlog has been collected. Without it the first thing a caller writes —
emit through a listener, close on the next line — discards the tail **silently**, because a
dropped invocation is indistinguishable from one never made.

Found by `ffm-build.test.ts`, which is the only test that can see it: the earlier callback leg
passed only because it happened to await inside the `try`. Two details hold it up:

- the count is **per listener**, not the global `Callback_Count`, so one listener's backlog
  cannot be held up by another's;
- it is decremented in `takeCallback` rather than after dispatch, which is exactly far enough
  because `dispatch$` reads its target _before_ collecting.

Java passes `timeout_ms = 0` when closing from the drain thread, since waiting there is
waiting for itself.

### `@scoped` is an assertion, not a check, and the failure is silent

It says a method does not retain the listener, and the Java binding acts on it by closing the
registration when the call returns — or when the future completes, since the async overload
uses `whenComplete` rather than try-with-resources, because the call is over long before the
operation is. `ffm-build.test.ts` runs that leg, and swapping it back to try-with-resources
fails it with the ticks empty.

Wrong on a retaining method, every later invocation is dropped with nothing reported. genffi
cannot check it — `run(t, events)` and `open(cfg, events) => Session` are the same shape —
which is why it is a tag rather than the default. CB005 only catches the cases where it
asserts nothing at all.

---

## Generated-file policy

### Every emitted file opens with `Code generated by genffi. DO NOT EDIT.`

The exact string, because Go tooling matches `^// Code generated .* DO NOT EDIT\.$` and a
reworded banner is worth nothing to it. One definition in `src/common/generated.ts`, applied
at `generateFile` (all Go), `toFile` (the Java binding), `ownClass` (the Java model), the
`makefile` template, the validator template, and as a root `$comment` in the schema.

A **new emitter has to opt in**; the tree-wide assertion in `src/__tests__/generate.test.ts`
is what catches one that forgets. Two things stay out: `java.additionalClasses` (the
consumer's content, not genffi's) and — as an addition rather than a replacement — the stub
note.

### A scaffold is four decisions, not one, and every one of them is asserted

Two exist: `go.cgo.init`'s `<cgo.pkg>/init.go` and `go.impl.scaffold`'s `<impl.pkg>/impl.go`
(`go.mod` is written the same way). Each is

1. **`File.once`** — written when absent, never rewritten afterwards;
2. **headed by `SCAFFOLD`** rather than `DO NOT EDIT`, which every Go tool keys on to skip a
   file and so would be wrong twice over on a file the consumer maintains;
3. **closed by a `FINGERPRINT` line**, which is the only reason a run can say the file has
   fallen behind; and
4. **opt-in**, because a frozen file that collides with what a consumer already has in that
   package is a build break genffi cannot see coming.

`generate.test.ts` pins the banner from both sides: "the generated banner" requires
`DO NOT EDIT` on every `.go` file of a full run — which is why `cfg()` there must enable
neither flag — and each scaffold's own `describe` requires its absence.

### The fingerprint hashes the body, and is compared generated-to-generated

Both halves are load-bearing. Hashing the _rendered file_ would drift every consumer's copy
whenever the banner prose changed; comparing against what is _on disk_ would report drift for
a filled-in method body, which is the one thing a scaffold exists to allow.

`scaffolded()` in `src/common/generated.ts` is where both hold, and `generate.test.ts` asserts
each direction: an edited body stays `skipped`, a moved definition comes back `drifted`. A
file with no marker reports nothing — silence, not a guess, since genffi never saw its
original.

### Anything the rewrite was doing has to be re-created before a file becomes a scaffold

The `impl` stubs are the case that shows why. Rewriting `gen.go` is what reported a method
the api declares and nobody implemented, so `impl.go` carries a `var _ api.X = (*X)(nil)` pin
per interface and the **compiler** reports it instead. Both directions are compiled in
`go-build.test.ts`: the pins hold on a complete file, and a file with one method removed fails
naming it.

A future scaffold has to answer the same question rather than only dropping the rewrite.

---

## Stage order

### The TypeScript diagnostics gate MUST run before the schema pass

`typescript-json-schema` builds its generator with `ignoreErrors` off, so for a source that
does not typecheck it returns null and genffi throws `Failed to create schema generator` —
no code, no file, no line — before TS001 can name the unresolved type. The gate existed and
was unreachable for exactly that reason.

Pinned by the `a source that does not typecheck` block in `src/__tests__/generate.test.ts`,
which fails if `analyzeSource` moves back below `generateJsonSchema`.

---

## Examples

### Each example owns exactly one story, and the tests assume it

`model.ts` is the typed service (structs, enums, `int`, arrays, async), `command-model.ts`
the command bus, `fold-model.ts` handles and folds, `data-model.ts` the model with no API,
`callback-model.ts` the listeners.

Before demonstrating something in one, check it is not already the point of another:
`model.ts` used to carry a `CommandHandler` that _was_ `command-model.ts`, and a `BlobReader`
fold that `fold-model.ts` covers better. [use-cases](../guide/use-cases.md) maps each pattern
and axis to the one example that shows it, and `src/__tests__/examples.test.ts` gates
`examples/gen-fold/` against drift because the documentation links into it.

---

## Toolchain and packaging

### `files: ["build"]` in `package.json` is the only thing that decides what ships

There is no `.npmignore`, and adding one back is the trap: it listed `node_modules/` and
`coverage/`, but its mere _presence_ made npm ignore `.gitignore` entirely, which is why the
tarball used to carry gitignored files. An allowlist and a denylist next to each other is the
problem; keep the allowlist.

### The `build-and-release` job installs the packed tarball and runs one real `generate()` from it

That is the only check that can see a runtime dependency that is undeclared, mis-scoped, or
nested rather than hoisted — `publint` and `attw` read the tarball's shape, not its behavior.
Two traps if that step is ever edited:

- `npm pack --silent` suppresses the **filename** too, so the destination has to be read from
  the last line of unsilenced stdout;
- without `--ignore-scripts` the `prepare` script (`lefthook install`) writes to that same
  stdout and the filename is lost in it.

### `ajv` is a dependency of the _generated_ validator, not of genffi

It appears only inside a template literal in `src/js/index.ts`. It is declared as an optional
`peerDependency`, and tsdown's `unused` check cannot reason about it either way, because it
reads the emitted bundle and the template literal looks like a real import.

### Do not `npm audit fix` the dev tree

And do not try `overrides: {"brace-expansion": "^5.0.8"}`: 5.x changed its export shape, so
`minimatch@3` throws `expand is not a function` and commitizen breaks. `overrides` cannot
reach bundled dependencies anyway, and the advisories live inside `node_modules/npm/**` — the
npm CLI that `@semantic-release/npm` vendors — plus `glob@7` under `commitizen`.

CI gates on `npm audit --omit=dev --audit-level=high` and reports the dev tree non-blocking.
Revisit only if a **runtime** dependency ever appears.

---

Test-suite invariants — which suite is the only one that can catch what, and the fixture
conventions that keep them honest — are in [testing](testing.md).
