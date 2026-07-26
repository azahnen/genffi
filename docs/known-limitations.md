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

### Arrays of basic types do not work across the boundary

**Symptom.** A `string[]` or `number[]` parameter, return value or struct field emits Go
that does not compile: `cannot use result (variable of type []string) as string value in
argument to (_Cfunc_CString)`, and one more error per position for the return type.

**Cause.** The type mapper and the value mapper disagree. `typeToCgo("string[]")`
correctly gives `**C.char`, but the value mapper resolves the _element_ type against
the scalar mapping first, so array-ness is dropped and a whole `[]string` is handed to
`C.CString`. The generic `CStringSlice` / `GoStringSlice` helpers are emitted into every
file and have no callers at all. Pinned by `src/go/__tests__/arrays.test.ts`, whose
fixture emits nine such errors and none on the custom-element path.

**Workaround.** Use an array of a custom struct — those work — or carry the list inside
a JSON payload.

_internal #43, #20_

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

## Go model target

### A model type referenced from another model type does not resolve

**Symptom.** The generated Go does not compile: `undefined: StoreConfig`.

**Cause.** The struct is _declared_ with only its first letter uppercased
(`Storeconfig`) but _referenced_ with its original casing (`StoreConfig`), so a
cross-type reference never finds its target.

**Workaround.** None. Affects any model with a `$ref` between types.

_internal #55_

### A numeric `@default` is emitted with the wrong Go type

**Symptom.** `cannot use ptr(8080) (value of type *int) as *float64 value`.

**Cause.** The default literal is emitted untyped, so Go infers `int`, while the field
is `float64` (every TypeScript `number` is).

**Workaround.** None short of editing the generated constructor.

_internal #56_

> Both of the above predate this documentation and are independent of the FFI path. The
> Go **api**, **cgo** and **impl** targets compile cleanly — see
> `src/__tests__/examples.test.ts`.

---

## Java target

### A `const` property declared last emits a trailing comma

**Symptom.** The record does not compile: `public record Ping(String at,)`.

**Cause.** A `const` property becomes a fixed accessor rather than a record component,
but the emitter decides where the parameter list ends by counting _all_ properties — so
the comma is only placed correctly when every const comes first. Affects both the record
header and the canonical constructor.

**Workaround.** Declare the discriminator (or any other `const`) before the ordinary
properties. Every example in this repository happens to.

_internal #58_

### A numeric `@default` is emitted with the wrong Java type

**Symptom.** `java.util.Objects.requireNonNullElse(port, 8080)` against a `Double`
component — an `int` literal where the type variable resolves to `Double`.

**Cause.** The same untyped-literal problem as the Go model target above: the default is
written out as the bare JSON literal. A boolean default is fine only because it boxes to
the component's own type.

**Workaround.** None short of editing the generated constructor.

_internal #59, and #56_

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

### Nothing compiles the generated Go in CI

`src/__tests__/examples.test.ts` checks that the committed
[`examples/gen-fold/`](../examples/gen-fold) matches what the generators produce, and
the Go in it has been compiled and vetted by hand — but there is no Go toolchain in CI,
so a future change could emit non-compiling Go and only the drift gate would notice
that _something_ changed, not that it broke.

If you are changing an emitter, build the output yourself:

```bash
npm run example:fold
cd examples/gen-fold && go build ./...   # needs a stub clib.NewInit()
```
