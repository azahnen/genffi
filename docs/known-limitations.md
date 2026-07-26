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

### `Ts2xApi` cannot express a 32-bit integer

**Symptom.** An `int` field has to be `bigint` (`int64`) or `number` (`float64`).

**Cause.** There is no DSL for it on the API side. The model side has one —
`@TJS-type integer` — but that keyword is read from JSDoc on a _property_, and the API
extractor only sees function-level doc tags, so an individual parameter has nowhere to
put it.

**Workaround.** Declare `bigint` and narrow on the far side.

_internal #8_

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

### A falsy or non-string `const` breaks the generated code

**Symptom.** A `const: false`, `const: 0` or `const: ""` emits an empty right-hand side;
a numeric or boolean const emits a quoted string into a typed declaration
(`const Port int = "42"`).

**Cause.** The const reader tests for truthiness rather than presence, and quotes
unconditionally. `@default` gets both right.

**Workaround.** Use `@default` where you can, or keep consts to non-empty strings.

_internal #44, #45_

### Object and array defaults are rejected

**Symptom.** `@default { … }` or `@default [ … ]` aborts generation with an error.

**Cause.** Deliberate. Values are rendered by a language-neutral string formatter with
no way to write a Go composite literal or a Java `List.of(…)`. The error message is the
contract.

_internal #46_

---

## TypeScript validator target

### The generated `validate.ts` does not run

**Symptom.** The emitted file parses and typechecks, but fails at module resolution or
at runtime.

**Cause.** Three separate things:

- it imports `{ … } from "../index.ts"`, a barrel genffi never generates
- the `validateCommand` dispatcher branches with `instanceof` against those names, but
  the command types are TypeScript _type aliases_ with no runtime value. It should
  switch on the discriminator property, which the schema already carries.
- it imports `./schema.json` relative to the `ts` output directory, while the `schema`
  target writes to `schema.basePath`

**Workaround.** Use the JSON Schema directly with your own Ajv setup. The schema itself
is correct and is the mature part of the model pipeline.

_internal #47, #48, #52_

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

## Ownership and lifetime

### `*cok` is never zeroed

**Symptom.** An `@optional` return reads as present when it was absent.

**Cause.** genffi emits `if ok { *cok = 1 }` and never writes `0`, though the README
described it as "written back as 0/1".

**Workaround.** Zero the variable before every call. Documented in
[memory-ownership](memory-ownership.md).

_internal #51_

### Handle slots are never reused

Not a bug, but worth knowing: the handle table grows monotonically for the life of the
process, and a closed slot is set to `nil` rather than recycled. A long-running process
that opens and closes many handles grows a slice of nils.

---

## Targets

### The JS / N-API target is incomplete

It currently emits a copy of the Go CGo wrapper rather than real Node bindings. Do not
use it.

### The generated code is compiled, but not run

`src/__tests__/go-build.test.ts` and `src/__tests__/java-compile.test.ts` generate into
a temporary directory and hand the result to `go build` and `javac`. Both skip when the
toolchain is missing, so `npm test` works without either; CI installs both and sets
`GENFFI_REQUIRE_COMPILERS=1`, which turns the skip into a failure.

```bash
node --run test:compilers   # JAVA_HOME, or a javac 17+ on PATH
```

What they do **not** do is exercise the library from C. Two narrow runtime checks exist
— the slice helpers are round-tripped in Go, and the Java `@default`s are asserted after
construction — but nothing loads the built shared library and calls an export, so the
handle table, the out-parameters and the free functions are verified by reading, not by
running.
