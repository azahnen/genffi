# Design decisions

Why genffi is shaped the way it is. Each entry states what was chosen, what the alternative
was, and what the alternative cost — so that a future change can argue with the reason rather
than rediscover it.

Nothing here is a rule you have to follow to _use_ genffi; the rules are in
[`docs/guide/`](../guide). This is the layer underneath them.

---

## The boundary

### One C ABI, and no function pointers in it

Everything crosses as C scalars, pointers with explicit lengths, or an `int64` id. A
[`@listener`](../guide/callbacks.md) — the one construct that would naturally be a function
pointer — instead crosses as a registration id, and the library **queues** invocations for the
caller to drain.

The alternative, a callback function pointer, cannot be served: cgo cannot call one without a
static shim, and Node cannot be entered from a foreign thread at all. The queue is what lets
Java, Node and a hand-written C caller consume one mechanism, and it is why adding a target
does not mean redesigning the callback path.

### One drain per concern

`Ffi_WaitAny` (futures) and `Callback_Next` (upcalls) are the same shape — a blocking-wait
export drained by one daemon thread — so a single Go-side select serving both looks like an
obvious economy. It is a deadlock.

A listener runs **inline** on the upcall thread (`genffi-upcall` by default), and a listener is consumer code. One that awaits
a future would be blocking the very thread that has to notice the completion. Keeping the
drains independent is what makes [the promise](../guide/callbacks.md#6-delivery-in-java) that a
slow listener cannot deadlock anything true. The same reasoning puts future _collection_ on
`genffi-collect` rather than on `genffi-await`: completing a `CompletableFuture` runs the
caller's dependents, and `thenApply(v -> other.join())` would wedge the drain.

A **two-way** callback needs a third thread for the same reason, and this is the shape that
forces it — the library parks a goroutine until the answer arrives, so whichever thread runs
the listener must not be the one that has to deliver that answer:

```
  inline (deadlock)                     on the pool (works)

  drain ──> listener                    drain ────> pool ──> listener
              └─> downcall                 │                   └─> downcall
                    └─> library parks      │                         └─> library parks
        ▲                    │             └──> picks the nested one up ──> pool ──> answers
        └── the only thread ─┘                                                  └─> unwinds
            that could deliver
```

Hence `genffi-answer`: cached so no nesting depth defeats it, daemon so an unanswered callback
never holds the JVM open, and emitted only when the api declares a method that answers back.

### Readiness is scanned, not queued

`Ffi_WaitAny` blocks until some operation completes and reports its id, and each id is reported
exactly **once** — `handed` on the Go side is what stops one operation reaching two collectors.
Scanning rather than queueing means a caller that never calls it still completes its
operations, where a queue of completed ids nobody drains would grow without bound.

The mirror-image hazard is that a completion can beat its own registration; see
[invariants](invariants.md#a-completion-can-beat-its-own-registration-and-the-map-is-the-rendezvous).

### A boundary violation panics

An unknown or twice-awaited future id, a call on a closed handle, a twice-collected invocation:
all panic across the boundary rather than returning an error code. In a JVM that means the
process.

The alternative is worse in both directions. A zero value handed to the implementation is a
wrong answer that propagates; a thread parked forever on a channel nothing will close is a
hang with no stack. A panic crossing the boundary is loud, immediate and easy to place — and
the consumer-side wrapper is what guarantees one await per id, so a panic means that wrapper
was bypassed or is wrong.

Delivery to a **closed listener registration** is the deliberate exception: it is dropped
silently, because a registration closing while the library is mid-emit is an ordinary race with
nobody left to tell, rather than a boundary violation.

### Length travels with the payload

`Uint8Array`, arrays and JSON payloads carry an explicit length — `<name>_length` for a
parameter, a `clen` out-parameter for a return, a companion field in a struct — instead of
relying on `strlen`. A payload with a NUL in the middle has to survive, and truncating one
silently is the failure mode this removes.

One length covers a whole array, which works because every element is either fixed-width or
NUL-terminated. `Uint8Array` elements are neither, which is why `Uint8Array[]` is refused
(API011) rather than emitted in a shape that would truncate.

### Enum ordinals are declaration indices

C receives the index a member was declared at, not the value TypeScript assigns it: in
`enum E { FS, GIT = 7 }`, `GIT` crosses as `1`. genffi reads _which_ members carry a value, not
what the value is, so the ABI stays independent of the source's numbering. The cost is that
reordering, inserting or removing a member changes the meaning of every value in flight, with
no error on either side — the append-only rule the guide states.

Go is the one target that sees the values: all-string members become `type E string` holding
the names, any valueless member makes it `type E int` holding the ordinals. Three emitters have
to agree on that branch; see [invariants](invariants.md#a-genapi-enum-has-two-go-shapes-and-three-emitters-have-to-agree-on-which).

### Struct fields cross by value

A `GenApi` `export type` becomes a C struct whose every field is a value, marshaled field by
field. There is no by-reference variant, because there is no shape it would fit: the C field is
not a pointer, and `&C<Type>(…)` is not valid Go. This is also why a `GenModel` type cannot be
a field of one (API015) — a JSON payload has no fixed extent to put inside a struct.

### A `GenModel` type crosses as JSON

Naming a model type in a `GenApi` signature is the one place the two extraction passes meet,
and it crosses as `char*` plus a `size_t` with generated `Marshal`/`Unmarshal` on the Go side
Jackson on the Java side and `JSON` on the Node side. Nothing about it is declared in the C header.

That is what makes the [command bus](../guide/use-cases.md#p1--command-bus) pattern possible:
adding a case to a command union changes `GenModel` and nothing at the ABI. The alternative —
emitting a C struct per model type — would put every protocol change in the header and give up
the one stable-ABI story genffi has.

---

## The definitions language

### JSDoc tags on ordinary TypeScript, not a DSL

A definitions file is valid TypeScript that typechecks against a real implementation, and every
genffi-specific decision is a JSDoc tag. So an editor, `tsc` and a reviewer all understand the
file without knowing genffi, and the same file can be imported by the TypeScript side of a
project.

The cost is that tags are invisible to the type system: `@scoped` being wrong is not a type
error. Where that cost was unacceptable the information is in the type instead — see async and
`int` below.

### Exactly one lifecycle tag, and no default

Every `GenApi` interface must carry one of `@singleton`, `@handle`, `@fold` or `@listener`
(API005/API006). A default would have to be `@singleton`, and an interface that meant to be a
handle would silently become a global — the wrapper compiles either way, and the mistake shows
up as shared state between callers.

### The tag is `@listener`, not `@callback`

Not a preference: TypeScript parses `@callback` as a `JSDocCallbackTag` and drops it from the
symbol's tag list, so the interface reads back as untagged and is reported as API005 with
nothing pointing at the tag that was written. It is the one tag name that is unavailable rather
than merely unused. The internal field and the C ABI keep the word `callback`, because a
listener is what you register and a callback is one invocation of it.

### `@scoped` is an assertion, not an inference

`run(target, events)` and `open(cfg, events) => Session` are the same shape, and only the author
knows which retains the listener. genffi cannot infer it, so rather than guess — and rather than
never offering the convenience — the tag lets the author assert it, and the Java binding acts on
the assertion by closing the registration around the call.

The consequence is stated plainly in the guide: a wrong `@scoped` drops later invocations with
nothing reported. The `Registration` overload is always generated and always correct, so the tag
adds convenience and never capability.

### Asynchrony is the return type, not a tag

A method returning `Promise<T>` is asynchronous, and nothing else marks it. A tag would let the
definitions file disagree with the implementation it is supposed to describe; the type cannot.
`@throws` and `@optional` compose with it orthogonally.

The Go side stays synchronous — Go's answer to async is a goroutine, so the wrapper supplies
one and the implementation is an ordinary blocking method. Making a method async is therefore a
change to the definitions file and to nothing anyone has written.

### `int` is a branded alias

TypeScript has one numeric type, so a 32-bit integer has no spelling of its own. genffi
recognizes `int` by name — but the declaration **must** carry the brand
(`number & { readonly __int: unique symbol }`), because `tc.typeToString` resolves a plain
`type int = number` straight back to `number`. An unbranded alias never reaches the extractor
and every use of it silently becomes a `float64`, which is why declaring one is API012 rather
than a degradation nobody notices.

The brand also makes `int` work in every position with no tag anywhere, since an intersection
carries an alias symbol and prints under its own name.

### A model reference is written fully qualified

`GenModel.Command.Base`, never the short name. `tc.typeToString` prints a namespaced alias under
its short name, which makes it indistinguishable from a `GenApi` struct called `Base` — and one
crosses as JSON while the other crosses by value. genffi reads the fully-qualified name
(`getFullyQualifiedName`), so the source has to carry one.

### `extends` flattens

Inheritance between `GenApi` interfaces re-emits every inherited member under the subinterface's
own name rather than producing Go interface embedding, because the C symbol namespace is flat
and every export has to be reachable by one name. The consequence worth internalizing is that
inheriting from a fold **producer** gives that fold a second producer, which is FOLD001.

### `@fold` and `@handle` are one trade-off, and `@handle` is the safe default

A handle pays one round trip to acquire and then N cheap calls; a fold pays nothing to acquire
and re-navigates from the root on every call. Both exist because both are right sometimes, and
the guide recommends `@handle` when unsure for an asymmetric reason: a fold that turns out to be
expensive is a silent performance problem, while a handle that turns out to be cheap costs one
index.

That a fold's receiver is cheap to re-derive is also what makes resolving it synchronously inside
an async `_Start` sound.

---

## Callbacks

### An argument crosses the way a return value does

No envelope struct and no JSON: each callback argument crosses under the mapping its own type
already has, through an out-parameter, allocated by the same converter a return value of that
type would use and freed with the same freer. So
[memory-ownership](../guide/memory-ownership.md) needed no new rule — "everything the library
hands you is yours to free" already covered it, only now some of it arrives through an accessor.

An **answer** to a two-way method inverts that consistently: it travels inwards, so it crosses
under the mapping a _parameter_ has, stays the caller's memory, and is only borrowed for the
duration of `_Return`. Which is the other half of the same contract, "what you pass stays
yours".

The design was picked _because_ it needed no new ownership rule. The cost it does carry is that
a new basic type now has to work in three directions rather than two.

### `@throws` is the whole of the two-way opt-in

A callback method that answers back parks the emitting goroutine until the answer arrives, and
that round trip fails in ways a fire-and-forget post cannot: the registration may be closed, the
queue may be shut down, the implementation may throw. A method carrying a value has nowhere to
report any of that, and handing the Go implementation an invented zero would be worse — so
`@throws` is required (CB001) rather than optional, which also keeps `_Return`'s error leg
unconditional.

No separate tag for the blocking, because unlike most blocking this one is **visible in the
signature**: a value came from somewhere, and the generated `api.<Iface>` changes shape, so the
Go implementation has to be edited to consume it.

### Unregistering waits for the backlog

`close()` stops delivery and then blocks until what the library already posted has been
collected. The obvious alternative — close immediately — silently discards the tail of a
listener's invocations, and a dropped invocation is indistinguishable from one never made. That
makes the first thing a caller writes (emit, then close on the next line) quietly wrong.

Closing from inside your own callback skips the wait, and must: the drain thread is the one that
would do the draining.

---

## Generation and files

### A target is selected by key presence

`api: {}` enables the Go API target with its defaults; omitting the key disables it. There are no
boolean switches, so there is one way to say "on" and one way to say "off", and commenting a
block out is a complete answer. Every path defaults to the target's own key, so the common
layout needs no paths at all.

### The config is TypeScript

`java.hooks` and `java.additionalClasses` are functions. A JSON or YAML config could express a
subset and would quietly be a second-class citizen, so the config is a module and genffi
transpiles it with the `typescript` it already ships. Node's own type stripping is not an option:
it is strip-only and rejects `namespace` and `enum` outright, which every definitions file is
made of, and the flag that would have transformed them was removed in Node 26.

### `strict` is off in `generate()` and on in the CLI

Adding a rule must never break an existing library consumer's build, so `generate()` reports and
returns. A CLI invocation is a fresh, interactive decision, so it aborts by default — generating
from input genffi knows is wrong is not a useful outcome at a prompt.

### Diagnostics are errors, and codes are retired rather than reused

There is no warning level: a rule earns a place only once generating anyway would be worse than
refusing. Codes are stable and never reused, so a code cited in a build log or an issue keeps its
meaning — and when a problem stops being one, the code is **retired**: it disappears from the
tables and is never issued again, so matching on it keeps working and simply never fires.

### The banner is machine-readable, and a scaffold says the opposite

`Code generated by genffi. DO NOT EDIT.` is the exact string because Go tooling matches
`^// Code generated .* DO NOT EDIT\.$`, and `go vet`, `golangci-lint`, coverage and review tools
all key on it. A reworded banner is worth nothing to them.

The three files genffi writes and does not own say `Scaffolded by genffi. Yours to edit.`
instead. Telling those same tools to skip a file the consumer maintains by hand would be worse
than saying nothing at all.

### Scaffolds are opt-in, written once, and fingerprinted

A file genffi writes once and never rewrites is the only way to hand over something that has to
be edited — the `@singleton` factory, the implementation skeletons. Three consequences follow,
each deliberate:

- **Opt-in**, because a frozen file colliding with what a consumer already has in that package
  is a build break genffi cannot see coming.
- **Fingerprinted**, because "never rewritten" leaves the question of whether the file is still
  the one genffi would write. The hash covers the generated body and is compared
  generated-to-generated, so a filled-in method never reads as drift and a reworded banner never
  does either.
- **Reported, not failed.** A drifted scaffold is named on stderr and the exit code stays `0`:
  the file is the consumer's, genffi did what it promised by leaving it alone, and a build that
  opted into a scaffold did not ask to be failed by one.

And whatever the rewrite was doing has to be re-created before a file becomes a scaffold —
`impl.go`'s `var _ api.X = (*X)(nil)` pins exist because rewriting `gen.go` was what reported an
unimplemented method, and the compiler now reports it by name instead.

### Names from the consumer's own code are configuration

`go.cgo.factory` and `java.jacksonPkg` both name something in the consuming project, so both are
settable with a default that is the plain case. The lesson that produced the rule: `jacksonPkg`
was hard-coded to one project's shading prefix, so everyone else got a polymorphic base that did
not compile. A new hard-coded name in an emitter is the same mistake.

### `ajv` is the generated code's dependency, not genffi's

Nothing in genffi imports ajv — it appears only inside the template literal that writes
`validate.ts`. So it is an **optional peer dependency**: a project that does not use the `ts`
target installs nothing, and one that does gets a version range to satisfy and a warning if it
does not. As a plain dependency it shipped to every consumer and still gave the ones who needed
it no compatibility guarantee.

### `go.mod` pins the version the toolchain suites compile

The default `go 1.24` is not a guess: it is the version every fixture is compiled under in
`go-build.test.ts`, so it is the one the generated code is known to build with. Two directives
and nothing else, because the emitted Go imports only this module and the standard library — a
`require` would be an invention.

---

## Deliberate limits

### No cancellation

`Future_Free` and `CompletableFuture.cancel` detach the caller from a pending operation and
discard its result; the Go work runs to completion and any side effect it has still happens.
Real cancellation means threading a `context.Context` through, which would change the Go
interface of **every** async method — including the synchronous-looking ones the implementation
author wrote. Left out rather than paid for.

### Handle slots are never recycled

The table grows monotonically and a closed slot is set to `nil`. So an index is valid for the
life of the process and a caller can never be handed a stale index that now means something
else — bought at the cost of a slice of nils in a long-running process that opens and closes
many handles.

### 64-bit only, and a C enum is assumed to be `int`

Pointers and `size_t` are eight bytes when computing struct layouts. `size_t` is read from the
platform's own ABI description and cast, so a 32-bit target throws while `Ffi` initializes
rather than reading fields at wrong offsets — a loud failure instead of a silently wrong layout.
The enum width is the single layout fact not taken from the platform: it is `int` for GCC, Clang
and MSVC without `-fshort-enums`, and genffi never emits an enumerator large enough to widen one.

### One arena per allocating call

A Java wrapper method opens an `Arena.ofConfined()` for its arguments and closes it on return.
A call that needs no native memory opens none at all — all-scalar arguments with no
out-parameter cell to allocate run in a plain `try`. What is still unoptimized is the case that
does allocate: a reusable per-thread arena would fix it, and needs a reset policy that survives
a downcall throwing.

### No virtual threads

A blocking downcall pins its carrier, so a virtual thread would commit a real one and only
obscure how many are committed. The binding uses two named daemon threads and two cached pools
instead, all of them countable.
