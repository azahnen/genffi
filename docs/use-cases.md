# Use cases

Two **patterns** — mutually exclusive ways to shape the FFI surface — and eight **axes**
that compose freely on top of either.

All five examples are runnable, and each owns one story: no example demonstrates a
pattern or an axis that another one already covers. This page maps the catalogue onto
them; [`examples/README.md`](../examples/README.md) is the index from the other
direction, with the driver and output directory for each.

```bash
npm run example           # typed service      → examples/gen/          (gitignored)
npm run example:command   # command bus        → examples/gen-command/  (gitignored)
npm run example:fold      # handles + folds    → examples/gen-fold/     (committed)
npm run example:data      # model only         → examples/gen-data/     (gitignored)
npm run example:callback  # listeners          → examples/gen-callback/ (gitignored)
```

`examples/gen-fold/` is committed, so the links below point at real generated code.

---

## Patterns

### P1 — Command bus

One `@singleton` with a single method whose parameter and return type are a `GenModel`
union. The entire FFI surface is one function that never changes shape; all the domain
richness moves into `GenModel` as a discriminated union carried as JSON.

```ts
namespace GenApi {
  /** @singleton */
  export interface CommandHandler {
    /** @throws */
    execute: (command: GenModel.Command.Base) => GenModel.Command.Base;
  }
}
```

Your implementation receives a `Command`, switches on the discriminator, and returns
another one. The JSON is genffi's: the generated `Unmarshal<Base>` decodes on the way in
and `Marshal<Base>` encodes on the way out, so the Go signature is
`Execute(command model.Base) (model.Base, error)` and nothing in it is bytes.

At the C boundary it still is — `char*` plus a `size_t` — which is what makes the ABI
stable: adding a command changes `GenModel` and nothing else.

**Drives:** every target. **Shown by:** [`examples/command-model.ts`](../examples/command-model.ts).
**Choose it when** you want a minimal, stable ABI and would rather version the protocol
as JSON than the boundary as C signatures. **Depends on:**
[api-contract § Model types](api-contract.md#model-types) and
[model-contract §4](model-contract.md#4-dispatchers).

### P2 — Typed service

Model the surface as `GenApi` interfaces and let every method become its own C export,
with structs and enums marshaled across the boundary.

**Drives:** Go api / cgo / impl, plus whatever model you also declare.
**Shown by:** [`examples/model.ts`](../examples/model.ts).
**Choose it when** you want the boundary itself typed and granular, and you control both
sides so an ABI change is a rebuild rather than a deployment.

---

## Axes

### A1 — Handle lifecycle

A stateful object crossing the boundary as an `int64` index: a `@singleton` factory
returns it, a structural closer frees it, and every method on it takes the index first.

```ts
/** @singleton */
export interface Stores {
  open: (cfg: StoreCfg) => Store;
  close: (store: Store) => void;   // the closer — one handle param, returns void
}

/** @handle */
export interface Store { … }
```

**Shown by:** [`examples/fold-model.ts`](../examples/fold-model.ts) →
[`Stores_Open` / `Stores_Close`](../examples/gen-fold/example/internal/clib/main/clib.go).
**Depends on:** [api-contract §4](api-contract.md#handle).

### A2 — Fold chain, one level

A cheap accessor with no handle of its own. Its methods are exported directly, each
replaying the navigation from the root handle.

**Shown by:** `Store → BlobReader` in [`examples/fold-model.ts`](../examples/fold-model.ts) →
[`BlobReader_Path`](../examples/gen-fold/example/internal/clib/main/clib.go). That example
owns folds outright: `model.ts` declares none, so the two do not show the same construct
under the same name with different members.
**Depends on:** [api-contract §4](api-contract.md#fold).

### A3 — Fold chain, multiple levels

Folds nest, and the parameters accumulate: a second-level method takes the handle, then
the first level's parameters, then its own.

```go
func ReadOnlyBlob_Exists(handle int64, basePath *C.char, path *C.char) C.short {
    folded := store_handles[handle].BlobReader(C.GoString(basePath)).ReadOnlyBlob(C.GoString(path))
```

**Shown by:** `Store → BlobReader → ReadOnlyBlob` in
[`examples/fold-model.ts`](../examples/fold-model.ts).
**Depends on:** [api-contract §5 R2](api-contract.md#r2--parameter-names-must-be-unique-along-a-chain-fold004) —
the parameter names must differ down the chain.

### A4 — Interface inheritance

`extends` between `GenApi` interfaces **flattens**: the subinterface re-exports every
inherited member under its own name, so one implementation yields two sets of C
exports.

**Shown by:** `WritableBlob extends ReadOnlyBlob` in
[`examples/fold-model.ts`](../examples/fold-model.ts).
**Depends on:** [api-contract §5 R3/R4](api-contract.md#r4--extends-flattens-and-interacts-with-r3).
**Watch out:** inheriting from a fold _producer_ gives that fold a second producer,
which is an error. `fold-model.ts` shows both the safe and the unsafe form, and says
which is which.

### A5 — API only

`GenApi` with **no `GenModel`** — the Go targets and nothing else. There is no data
model to generate, so `schema`, `java`, `ts` and `go.model` are simply not configured.

**Shown by:** [`examples/fold-model.ts`](../examples/fold-model.ts) +
[`scripts/example-fold.ts`](../scripts/example-fold.ts). This is what the real
downstream consumer ships.

### A6 — Model only

`GenModel` with **no `GenApi`** — JSON Schema, Java records, Go structs and Ajv
validators, with no FFI boundary at all. genffi as a plain DTO generator, and the mirror
image of A5.

The [dispatchers](model-contract.md#4-dispatchers) come with it: `validate<Ns>` in
TypeScript, `Marshal<T>` / `Unmarshal<T>` in Go — including the discriminator switch for a
polymorphic base — and Jackson's `@JsonSubTypes` in Java. None of them needs a boundary to
be worth having.

There is nothing to configure away except the API targets: no `go.api` / `cgo` / `impl`,
and no `java.api`.

**Shown by:** [`examples/data-model.ts`](../examples/data-model.ts) +
[`scripts/example-data.ts`](../scripts/example-data.ts), which is also the only driver
that uses `classSuffixes`, `hooks` and `additionalClasses` — the three
[`java`](configuration.md#java) knobs that shape how the model is named and extended.
**Also pinned by:** `src/json-schema/__tests__/model-only.fixtures.ts`.

### A7 — Async

A method declared `=> Promise<T>` and nothing else. The C ABI splits it into a
non-blocking `Store_Prefetch_Start` returning a future id and a `Store_Prefetch_Await`
that produces the value; Java gets a `CompletableFuture<T>`. The Go implementation stays
an ordinary blocking method — the wrapper supplies the goroutine.

```ts
/** @throws */
prefetch: (path: string) => Promise<Uint8Array>;
```

Composes with `@optional`, `@throws`, handles and folds alike. It does **not** compose
with a fold _producer_ (ASY003) or with a closer (ASY004).

**Shown by:** `Store.prefetch` in [`examples/model.ts`](../examples/model.ts).
**Depends on:** [api-contract §7](api-contract.md#7-async-methods), and see
[known limitations](known-limitations.md#async) for cancellation and where your
continuations run.

---

### A8 — Callbacks

A `@listener` interface, taken as a parameter. It is the only axis that reverses the
direction: you implement it and the core calls it, for progress, events and log lines.

```ts
/** @listener */
export interface SyncEvents {
  onProgress: (done: int, total: int) => void;
}

/** @singleton */
export interface Syncs {
  run: (target: string, events: SyncEvents) => void;
}
```

No function pointers cross — the library queues each invocation and the binding drains it
on one daemon thread, which is what lets Java, Node and hand-written C share a mechanism.
A method returning `void` is fire-and-forget; the arguments cross under the mapping their own
type already has, so the caller frees them exactly as it frees a return value. A method carrying
`@throws` **answers back** instead — the library waits, and the answer crosses inwards under the
mapping a _parameter_ has, staying the caller's memory.

Composes with handles, folds and the command bus alike, and a two-way listener may call into the
library from its own body. It does **not** compose with a value that has nowhere to report a
failed round trip (CB001), an answer that is a `@handle` or a `@fold` (CB006), a `Promise`
(CB002), or any position but an inbound parameter (CB003).

**Shown by:** `SyncEvents` in
[`examples/callback-model.ts`](../examples/callback-model.ts), whose `mayReplace` is the
two-way one.
**Depends on:** [callbacks](callbacks.md), and see
[known limitations](known-limitations.md#callbacks) for the back-pressure caveat.

---

## Choosing

| If you…                                                        | …then                                                                                                                                  |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| control only one side of the boundary, or ship them separately | **P1**. One function, versioned JSON, no ABI break.                                                                                    |
| control both sides and rebuild them together                   | **P2**. Typed and granular.                                                                                                            |
| have an object that owns state, or is expensive to reach       | `@handle` — pay one round trip, then N cheap calls.                                                                                    |
| have an accessor that is cheap to re-derive from its parent    | `@fold` — pay nothing to acquire, re-navigate every call.                                                                              |
| are unsure between the two                                     | `@handle`. A fold that turns out to be expensive is a silent performance problem; a handle that turns out to be cheap costs one index. |
| are tempted by `extends`                                       | check whether the parent produces a fold first.                                                                                        |
| have an operation slow enough that a blocked caller is a cost  | `Promise<T>` — one drain thread serves them all, so hundreds in flight is fine.                                                        |
| need no FFI at all, only the types                             | **A6**. Drop every API target and genffi is a DTO generator.                                                                           |
| need the core to tell you something rather than answer you     | **A8**. A `@listener` — but note it cannot answer _back_, so keep the reply on an ordinary method.                                     |
