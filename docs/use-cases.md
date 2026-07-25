# Use cases

Two **patterns** — mutually exclusive ways to shape the FFI surface — and six **axes**
that compose freely on top of either.

All three examples are runnable:

```bash
npm run example          # typed service      → examples/gen/       (gitignored)
npm run example:command  # command bus        → examples/gen-command/ (gitignored)
npm run example:fold     # handles + folds    → examples/gen-fold/  (committed)
```

`examples/gen-fold/` is committed, so the links below point at real generated code.

---

## Patterns

### P1 — Command bus

One `@singleton` with a single byte-in / byte-out method. The entire FFI surface is one
function that never changes shape; all the domain richness moves into `Ts2xModel` as a
discriminated union carried as JSON.

```ts
namespace Ts2xApi {
  /** @singleton */
  export interface CommandHandler {
    execute: (command: Uint8Array) => Uint8Array;
  }
}
```

Your implementation deserializes the bytes into a `Command`, switches on the
discriminator, and serializes a response back.

**Drives:** every target. **Shown by:** [`examples/command-model.ts`](../examples/command-model.ts).
**Choose it when** you want a minimal, stable ABI and would rather version the protocol
as JSON than the boundary as C signatures. See
[model-contract §4](model-contract.md#4-the-command-convention) for the `Command` /
`Base` naming requirement.

### P2 — Typed service

Model the surface as `Ts2xApi` interfaces and let every method become its own C export,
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

**Shown by:** `BlobReader` in both `model.ts` and `fold-model.ts` →
[`BlobReader_Path`](../examples/gen-fold/example/internal/clib/main/clib.go).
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

`extends` between `Ts2xApi` interfaces **flattens**: the subinterface re-exports every
inherited member under its own name, so one implementation yields two sets of C
exports.

**Shown by:** `WritableBlob extends ReadOnlyBlob` in
[`examples/fold-model.ts`](../examples/fold-model.ts).
**Depends on:** [api-contract §5 R3/R4](api-contract.md#r4--extends-flattens-and-interacts-with-r3).
**Watch out:** inheriting from a fold _producer_ gives that fold a second producer,
which is an error. `fold-model.ts` shows both the safe and the unsafe form, and says
which is which.

### A5 — API only

`Ts2xApi` with **no `Ts2xModel`** — the Go targets and nothing else. There is no data
model to generate, so `schema`, `java`, `ts` and `go.model` are simply not configured.

**Shown by:** [`examples/fold-model.ts`](../examples/fold-model.ts) +
[`scripts/example-fold.ts`](../scripts/example-fold.ts). This is what the real
downstream consumer ships.

### A6 — Model only

`Ts2xModel` with **no `Ts2xApi`** — JSON Schema, Java records, Go structs and Ajv
validators, with no FFI boundary at all. genffi as a plain DTO generator.

**Pinned by:** `src/json-schema/__tests__/model-only.fixtures.ts`. No example ships this
shape; drop the `go.api` / `cgo` / `impl` keys from any of the drivers and you have it.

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
