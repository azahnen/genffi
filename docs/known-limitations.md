# Known limitations

Things that will bite you, with the workaround where there is one. Each entry names an
internal tracking id in plain text (`internal #43`) — those are not links; the backlog
they refer to is not part of the published repository.

For the rules genffi actively checks, see [validation](validation.md).

---

## Extraction

### A method genffi cannot parse is dropped or corrupted, not reported

**Symptom.** A method is missing from the generated FFI, or its signature is subtly
wrong — a union return truncated to its first member, a parameter carrying a fragment
of another type.

**Cause.** Signatures are read with a regular expression over the printed type rather
than through the compiler's signature API.

**Workaround.** Keep to `(a: T, b: U) => R`: no function-typed parameters, no unions,
no generics. Run with [`strict`](validation.md) and these become `API002`, `API003` and
`API007` instead of silence.

_internal #17_

---

## Marshaling

### `Uint8Array[]` cannot cross the boundary

**Symptom.** Generation reports **API011** for an array of `Uint8Array` in any position.

**Cause.** Deliberate. An array carries one `_length` for the whole array, which is
enough for elements that are fixed-width or NUL-terminated. `Uint8Array` elements are
neither: each needs its own extent and there is nowhere in the C shape to put it. The
emitted form would truncate at the first null byte, so it is refused instead.

**Workaround.** Wrap the elements in an `export type` with an explicit length field, or
concatenate them into one `Uint8Array`.

_internal #43_

### Object and array defaults are rejected

**Symptom.** `@default { … }` or `@default [ … ]` aborts generation with an error.

**Cause.** Deliberate. Values are rendered by a language-neutral string formatter with
no way to write a Go composite literal or a Java `List.of(…)`. The error message is the
contract.

_internal #46_

---

## TypeScript validator target

### It needs `ajv` on the consumer's side

The emitted file is the only generated output with a runtime dependency: `import { Ajv }
from "ajv"`. genffi does not vendor it, and nothing in the generated tree declares it —
add it to the consuming project yourself.

It **does** run, as of 2026-07-26. Two defects previously stopped it: an import of
`"../index.ts"`, a barrel genffi never generates, and a hard-coded `./schema.json` that
the `schema` target writes somewhere else entirely. Both are fixed, and
`src/js/__tests__/run.test.ts` executes the emitted module in a child `node` on every
run, so a regression fails the build rather than reaching a consumer.

_internal #47, #52_

### `Consts` and `Enums` are not excluded from the validators

**Symptom.** A `validateEnumsLogLevel` export appears alongside your data validators.

**Cause.** Every other target filters the two reserved namespaces out; this one does
not.

**Workaround.** Ignore the extra exports.

---

## Hard-coded to one consumer

Three things assume a specific downstream project and are not configurable:

- the `validateCommand` dispatcher requires a namespace named exactly `Command` holding
  a type named exactly `Base`
- the CGo wrapper calls `clib.NewInit()` by that exact name
- the Java output uses shaded `shadow.com.fasterxml.jackson` imports

_internal #18_

---

## Async

### It cannot be cancelled

`Future_Free`, and `CompletableFuture.cancel` above it, detach you from a pending operation
and discard its result. The Go work runs to completion and any side effect it has still
happens. Threading a `context.Context` through would change the Go interface of every async
method, so it was left out deliberately.

_internal #68_

### One blocked thread per operation in flight

Each `_Await` parks a thread until its result is ready, and `Ffi.ASYNC` grows to match.
Virtual threads do not help: a blocking downcall pins its carrier. Fine for a handful of
concurrent operations, wrong for hundreds — drive `Future_Poll` from your own scheduler if
you need that shape.

_internal #67_

### A closer cannot be async

`(store: Store) => Promise<void>` is reported as **ASY004**. The handle slot is released by
the call that runs the closer, and an awaited release would leave it live for an unbounded
time. Do the asynchronous teardown behind a synchronous closer.

_internal #69_

### An async factory does not compose with try-with-resources

The handle arrives inside the future, not in the `try` header, so it has to be closed in a
`whenComplete` instead.

---

## The Java binding

### It needs Java 22, and native access

`java.api` emits `java.lang.foreign` code, which left preview in **Java 22**. The
`GenModel` records are unaffected and still compile on 17. The consuming JVM also needs
`--enable-native-access` for whatever loads the binding — a warning today, an error in a
future release.

### 64-bit only

Pointers and `size_t` are taken to be eight bytes when computing struct layouts. `size_t`
is read from the platform's own ABI description and cast, so a 32-bit target throws
`ClassCastException` while `Ffi` initializes rather than reading fields at wrong offsets.

### A C enum is assumed to be `int`

True for GCC, Clang and MSVC without `-fshort-enums`, and genffi never emits an
enumerator large enough to widen one. It is the single layout fact not taken from the
platform.

### One arena per call

Each wrapper method opens an `Arena.ofConfined()` for its arguments and closes it on
return. Correct, and an allocation per call — measurable in a hot loop, not yet
optimized.

---

## Ownership and lifetime

### Handle slots are never reused

Not a bug, but worth knowing: the handle table grows monotonically for the life of the
process, and a closed slot is set to `nil` rather than recycled. A long-running process
that opens and closes many handles grows a slice of nils.

---

## Targets

### The JS / N-API target is incomplete

It currently emits a copy of the Go CGo wrapper rather than real Node bindings. Do not
use it.

### Most of the generated code is compiled, and every target but one is run

`go-build.test.ts`, `java-compile.test.ts` and `ffm-compile.test.ts` generate into a
temporary directory and hand the result to `go build` and `javac`. They skip when the
toolchain is missing, so `npm test` works without one; CI installs them and sets
`GENFFI_REQUIRE_COMPILERS=1`, which turns the skip into a failure.

```bash
node --run test:compilers   # JAVA_HOME, or a javac on PATH; go; make; cc
```

Above that, four suites **run** what was generated:

- `ffm-build.test.ts` links the CGo wrapper into a real shared library through the
  emitted `Makefile`, compiles the Java binding against it, and executes a program that
  round-trips every supported shape
- `go-build.test.ts` runs the slice helpers, and — under `-race` — the handle table and
  the future registry, which are the two pieces of runtime no method signature produces
- `js/__tests__/run.test.ts` executes the emitted `validate.ts` in a child `node`
- `clayout.test.ts` checks every generated struct layout against `cc`'s own `sizeof`,
  `_Alignof` and `offsetof`

What is still verified by reading rather than running: the **C** and **Node** sides. There
is no test that calls an export from C, and the JS/N-API target does not exist. The Go
out-parameters and free functions are exercised, but only through the Java binding, and
`Future_Poll` / `Future_Free` / `Future_Count` only from Go — no binding calls them,
because the Java side blocks in `_Await` instead.
