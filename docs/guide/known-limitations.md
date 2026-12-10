# Known limitations

Things that will bite you, with the workaround where there is one. Each entry names an
internal tracking id in plain text (`internal #43`) — those are not links; the backlog
they refer to is not part of the published repository.

For the rules genffi actively checks, see [validation](validation.md).

---

## Extraction

### Only `(a: T, b: U) => R` signatures cross the boundary

**Symptom.** Generation reports `API002`, `API003` or `API007` for a method, and it is
absent from the generated FFI.

**Cause.** The C ABI has no representation for a function-typed parameter, a union, a
generic or an inline object type. Signatures are read through the TypeScript checker, so
the type in the message is exactly what you wrote.

**Workaround.** Keep to `(a: T, b: U) => R` over basic and `GenApi`-declared types. Use
`@optional` for a value that may be absent rather than a `| undefined` return, and declare
an `export type` instead of an inline object. If what you wanted was a **callback** — an
inline `(v: T) => void` parameter for the library to call — declare it as a
[`@listener`](callbacks.md) interface and take that instead; the boundary cannot carry a
function, but it can carry a registration.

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

### A `GenModel` type is a parameter or a return type, and nothing else

**Symptom.** Generation reports **API014** for `GenModel.<Ns>.<T>[]`, or **API015** for a
model type used as a field of a `GenApi` `export type`.

**Cause.** Deliberate, and the same shape of reason in both cases. A model type crosses as
one JSON payload — a pointer and a length — so an array of them would need one length per
element, exactly the `Uint8Array[]` problem above; and a `GenApi` struct's fields all
cross **by value** inside a C struct, which has nowhere to put a payload of unknown
extent.

**Workaround.** Declare a `GenModel` type with the array, or the field, inside it, and
name that. One payload then carries the lot, which is what the JSON encoding is for.

### The Java JSON leg is compile-checked, not run

**Symptom.** None at generation time. The one test that _runs_ the boundary does not exercise
a `GenModel`-typed signature.

**Cause.** Running it needs a real Jackson on the class path, and the test suite stubs Jackson
rather than downloading it, so that the tests need no network. The Go half of the same leg _is_
run — a union goes through the exported function and comes back decoded, which is where a
payload measured before it was encoded, or a discriminator switch decoding into the wrong
member, would show up. What is unverified by execution is the Java binding's own JSON
marshaling, which is compiled but never executed.

### Object and array defaults are rejected

**Symptom.** `@default { … }` or `@default [ … ]` aborts generation with an error.

**Cause.** Deliberate. Values are rendered by a language-neutral string formatter with
no way to write a Go composite literal or a Java `List.of(…)`. The error message is the
contract.

_internal #46_

### `Record<string, T>` in a model type generates a class nobody declares

**Symptom.** A field comes out typed `Record` — a Go struct and a Java class of that name,
neither of which is emitted — and `schema.json` grows a top-level `Record` definition
alongside the namespaces.

**Cause.** `Record` is a named type alias, so `typescript-json-schema` refs it by name
instead of inlining it. The definition lands outside every `GenModel` namespace, where the
depth rule leaves it out of the Go and Java model, and `Record` is a Java type name besides.

**Workaround.** Write the index signature, `{ [key: string]: T }`, which inlines and comes
out as `map[string]any` / `Map<String, Object>` — see
[the type mapping](model-contract.md#the-type-mapping). Where the value type matters, declare
a `GenModel` type with the fields you expect and reference that.

---

## TypeScript validator target

### It needs `ajv` on the consumer's side

The emitted file is the only generated output with a runtime dependency: `import { Ajv }
from "ajv"`. genffi does not vendor it — add it to the consuming project yourself.

genffi declares it as an **optional peer dependency** (`^8.20.0`), which is what it
actually is: nothing in genffi imports ajv, it appears only inside the template literal
that writes `validate.ts`. So a project that does not use the `ts` target installs nothing
extra, and one that does gets a version range to satisfy and a warning from npm if it
does not.

The emitted module runs as generated — it imports nothing but `ajv` and the `schema.json`
path genffi computed for it, and a test executes it in a child `node` on every build.

_internal #40, #47, #52_

### `Consts` and `Enums` are not excluded from the validators

**Symptom.** A `validateEnumsLogLevel` export appears alongside your data validators.

**Cause.** Every other target filters the two reserved namespaces out; this one does
not.

**Workaround.** Ignore the extra exports.

---

---

## Async

### It cannot be cancelled

`Future_Free`, and `CompletableFuture.cancel` above it, detach you from a pending operation
and discard its result. The Go work runs to completion and any side effect it has still
happens. Threading a `context.Context` through would change the Go interface of every async
method, so it was left out deliberately.

_internal #68_

### A continuation runs on a genffi thread

Whatever you chain onto the returned `CompletableFuture` runs on `genffi-collect`, the pool
that collects results — not on the thread that made the call. That is ordinary
`CompletableFuture` behavior rather than a genffi choice, but it is worth knowing: heavy or
blocking work in a `thenApply` occupies a pool thread. Use the `…Async` combinators with your
own executor to place it yourself.

### A closer cannot be async

`(store: Store) => Promise<void>` is reported as **ASY004**. The handle slot is released by
the call that runs the closer, and an awaited release would leave it live for an unbounded
time. Do the asynchronous teardown behind a synchronous closer.

_internal #69_

### An async factory does not compose with try-with-resources

The handle arrives inside the future, not in the `try` header, so it has to be closed in a
`whenComplete` instead.

---

## Callbacks

### A callback that answers back must be `@throws`

**Symptom.** Generation reports **CB001** for a `@listener` method that returns a value or is
`@optional` without also being `@throws`, **CB006** for one answering with a `@handle` or a
`@fold`, or **CB002** for one returning a `Promise`.

**Cause.** A callback that answers back parks the emitting goroutine until the answer arrives,
and that round trip fails in ways a fire-and-forget post cannot: the registration may already
be closed, the queue may have been shut down, and your own implementation may throw. A method
carrying a value has nowhere to report any of it, and the wrapper would have to hand the Go
implementation an invented zero — so `@throws` is required rather than optional, which also
keeps `_Return`'s error leg unconditional.

`CB006` is the direction. An answer travels _inwards_, so a `@handle` would be the caller
choosing an index into the library's own table and a `@fold` is a navigation chain rather than a
value. `CB002` is the mechanism: the future registry serves downcalls, and there is no id for a
callback to hand back through it.

**Fix.** Add `@throws`, and take the `error` on the Go side. `=> void` with `@throws` is legal
too, for a question whose answer is only whether you objected.

**See** [callbacks §2](callbacks.md#2-fire-and-forget-or-answering-back).

---

### A slow listener grows the library's queue

**Symptom.** `Callback_Count()` climbs and does not come back down.

**Cause.** One drain thread delivers fire-and-forget callbacks inline, so a listener that blocks
delays every callback behind it while the library keeps posting. It cannot _deadlock_ anything —
the library is not waiting for a fire-and-forget post, and async is drained by a thread of its
own, so a listener may even `join()` a future — but the queue is unbounded and the backlog is
real memory.

A **two-way** method is the same story with the sign flipped: the library _is_ waiting, so a slow
one holds up the goroutine that asked rather than the ones behind it. There is no timeout, and
`Callback_Count()` is likewise the only sign. `Callback_Shutdown()` releases every parked
goroutine, so teardown is never what hangs.

**Workaround.** Keep listener bodies short and hand anything slow to your own executor. A
per-listener dispatch pool for the fire-and-forget path is the obvious refinement and needs no
ABI change — two-way methods already have one, `genffi-answer`, for a different reason
([callbacks §6](callbacks.md#a-two-way-method-runs-on-genffi-answer-instead)).

---

### `@scoped` is an assertion genffi cannot check

**Symptom.** A listener passed through a `@scoped` overload stops firing partway through,
with nothing reported.

**Cause.** `@scoped` says "this method does not retain the listener", and the binding acts on
it by closing the registration when the call returns (or when the future completes). If the
method _does_ retain it — an `open(cfg, events) => Session` whose `Session` keeps reporting
— every later invocation is posted to a listener nothing is registered for, and dropped.

genffi cannot tell the two apart: `run(target, events)` and `open(cfg, events) => Session`
are the same shape, and only the author knows which is which. That is the whole reason the
tag exists rather than the behavior being the default.

**Workaround.** Leave `@scoped` off when you are unsure. The `Registration` overload is
always generated and always correct; the tag only adds a convenience.

---

### Delivery to a closed registration is silent

**Symptom.** A listener stops receiving after `close()`, with nothing reported.

**Cause.** Deliberate, and different from the handle-table policy of panicking on a closed
slot. A registration closing while the implementation is mid-emit is an ordinary race rather
than a boundary violation, and there is nobody left to deliver to — taking the process for it
would be wrong.

Note this is only about posts made _after_ the close. Ones already posted are delivered:
`close()` waits for the listener's backlog to be collected before it returns, which is what
makes "emit, then close on the next line" work at all.

**Workaround.** `Callback_Count()` is what makes the drop observable; close the registration
after the work that reports through it has finished.

---

### Closing from inside your own callback drops the rest

**Symptom.** A listener that closes its own registration stops receiving, including
invocations the library had already posted behind the one being handled.

**Cause.** `close()` normally waits for the listener's backlog to drain, and that wait is
skipped here because it cannot be honoured: the drain thread is the thread asking, so waiting
on it would be waiting for itself.

**Workaround.** Set a flag in the callback and close from the thread that owns the
registration.

---

## The Java binding

### It needs Java 22, and native access

`java.api` emits `java.lang.foreign` code, which left preview in **Java 22**. The
`GenModel` records are unaffected and still compile on 17. The consuming JVM also needs
`--enable-native-access` for whatever loads the binding — a warning today, an error in a
future release.

Both facts, and the `java.library.path` the library has to be found on, are emitted with
your own values filled in as `<java.api.pkg>/package-info.java`. Nothing enforces them:
genffi does not own your build, so a missing flag surfaces as a JVM warning or an
`UnsatisfiedLinkError` rather than as a diagnostic here.

### 64-bit only

Pointers and `size_t` are taken to be eight bytes when computing struct layouts. `size_t`
is read from the platform's own ABI description and cast, so a 32-bit target throws
`ClassCastException` while `Ffi` initializes rather than reading fields at wrong offsets.

### A C enum is assumed to be `int`

True for GCC, Clang and MSVC without `-fshort-enums`, and genffi never emits an
enumerator large enough to widen one. It is the single layout fact not taken from the
platform.

### One arena per call that needs native memory

A wrapper method opens an `Arena.ofConfined()` for its arguments and closes it on return —
one allocation per call, measurable in a hot loop.

A call that needs no native memory opens none: if every argument is a scalar (a number, a
boolean, an enum ordinal, a handle index) and there is no `@optional`, `@throws`,
length-carrying or by-value-struct return to allocate an out-parameter cell for, the
downcall runs in a plain `try` block. That covers a closer, an async `_Await` with a scalar
result, and any arithmetic-shaped method.

What is still unoptimized is the case that does allocate: every string, array or struct
argument pays for a fresh arena. A reusable per-thread arena would fix that, and needs a
reset policy that survives a downcall throwing.

_internal #65_

---

## The Node binding

### A `bigint` inside a model type comes back as a `number`

**Symptom.** Receiving a `GenModel` value with a `bigint` field gives a `number` where the type
says `bigint`, exact only below 2^53. Sending one works: the binding writes a `bigint` as a raw
JSON number.

**Cause.** A model value is read with plain `JSON.parse`, which cannot know which numbers the
type declares as `bigint`. A `bigint` in a `GenApi` signature or struct is unaffected: that
crosses as a C `int64_t`, not as JSON.

**Workaround.** Convert with `BigInt(…)` where you read such a field, or use `number` in the
model where the range allows. The fix is a reviver generated from the schema's `int64` fields.

### Windows has never run it

The binding has run on macOS arm64 and Linux arm64. It names `<lib>.dll` on Windows, but nothing in
the test suite or CI has loaded it there.

---

## Ownership and lifetime

### Handle slots are never reused

Not a bug, but worth knowing: the handle table grows monotonically for the life of the
process, and a closed slot is set to `nil` rather than recycled. A long-running process
that opens and closes many handles grows a slice of nils.

---

## Targets

### The C side is verified by reading, not by running

Everything genffi emits is compiled, and the Go wrapper, the Java and Node bindings, the struct
layouts and the TypeScript validators are also **executed** by the test suite. One thing is
not: there is no test that calls an export from **C**. The Go out-parameters and free functions
are exercised, but only through the two bindings.

Which suite covers what is in [design § how genffi is verified](../design/testing.md).
