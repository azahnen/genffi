# genffi

**Generate FFI bindings and data models from a single TypeScript source of truth.**

You describe your API surface and data model once, in TypeScript. genffi extracts it
and emits matching code across languages — a JSON Schema, Java DTOs, a Go data model,
Go interface definitions, a Go **CGo shared-library wrapper** (`//export`ed C ABI),
Go implementation stubs, and TypeScript (Ajv) validators.

The intended architecture: implement a **core in Go**, compile it to a **C shared
library** via the generated CGo wrapper, and call into it from other languages (Java,
Node, …) through the FFI — with every side's types staying in sync with the one TS
definition.

> Status: the Go, Java, and JSON-Schema targets are the mature, load-bearing ones.
> The JS / N-API target is **experimental and incomplete** — see
> [Targets](#targets) and [Known limitations](./docs/known-limitations.md).

## Documentation

This README is the overview. **[`docs/`](./docs) is the contract** — the exact rules a
definitions file and a config must satisfy, including the conventions that are not
visible in the syntax:
[`GenApi`](./docs/api-contract.md) · [`GenModel`](./docs/model-contract.md) ·
[use cases](./docs/use-cases.md) · [configuration](./docs/configuration.md) ·
[validation](./docs/validation.md) · [callbacks](./docs/callbacks.md) ·
[FFI memory ownership](./docs/memory-ownership.md) ·
[known limitations](./docs/known-limitations.md).

---

## How it works

`generate(cfg)` runs **two independent extraction passes** over your source `.ts`
file, because behavior and data are described differently:

| Pass      | Source construct                | Mechanism                | Drives                                      |
| --------- | ------------------------------- | ------------------------ | ------------------------------------------- |
| **Model** | `GenModel.*` types/enums/consts | `typescript-json-schema` | JSON Schema, Java, Go model, TS validators  |
| **API**   | `GenApi.*` interfaces           | TS compiler AST walk     | Go api, CGo wrapper, Go stubs, Java binding |

Everything you want generated must live under one of two namespaces:

- **`GenModel`** — your data types (records, enums, constants, config objects).
- **`GenApi`** — your behavioral interfaces (services and their methods).

Types and namespaces outside these prefixes are ignored.

---

## Defining an API (`GenApi`)

An API is a set of interfaces whose methods become FFI-exported functions. Method
semantics are controlled with **JSDoc annotations** on the interface or method.

```ts
namespace GenApi {
  /** @singleton */
  interface CommandHandler {
    execute: (command: Uint8Array) => Uint8Array;
  }

  /** @singleton */
  interface Stores {
    open: (cfg: StoreCfg) => Store;
    close: (store: Store) => void;
  }

  /** @handle */
  interface Store {
    config: () => StoreCfg;
    status: () => StoreStatus;
    blobReader: (basePath: string) => BlobReader;
  }

  /** @fold */
  interface BlobReader {
    path: () => string;
    /** @throws */
    syncBlobsToFs: (path: string) => string;
  }
}
```

### Interface annotations

Exactly one per interface — there is no default, and an untagged interface does not
compile.

| Tag          | Meaning                                                                                                                                                                      |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@singleton` | One global instance, created in the generated `InitLibrary()` via `clib.NewInit()` — the one function **you** own, scaffolded once with `go.cgo.init`.                       |
| `@handle`    | Stateful object passed across the FFI boundary as an `int64` index into a generated handle table (`<type>_handles`). Returned by factory methods, consumed by later calls.   |
| `@fold`      | A lightweight accessor object whose methods are **inlined** into the parent's call chain instead of getting their own handle — avoids a round-trip for cheap value objects.  |
| `@listener`  | The boundary the other way: **you** implement it and the library calls it. Crosses as a registration id, never as a function pointer — see [callbacks](./docs/callbacks.md). |

> Summaries. Declaration order, parameter uniqueness along a fold chain, the structural
> `close` convention and the interaction between `extends` and `@fold` are normative in
> [`docs/api-contract.md`](./docs/api-contract.md).

### Method annotations

| Tag         | Effect on the generated C ABI                                                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@throws`   | Adds a `cerr **C.char` out-parameter; a non-nil Go `error` is written back as a C string the caller owns.                                                    |
| `@optional` | Adds a `cok *C.short` out-parameter, written back as `1` when the value is present and `0` when it is absent.                                                |
| `@scoped`   | On a method taking a `@listener`: asserts it is not retained past the call, so Java also gets an overload taking the interface itself. Changes no signature. |

Asynchrony is not a tag — it is the return type. A method declared `=> Promise<T>` is split
into a non-blocking `_Start` that returns a future id and an `_Await` that produces the
value, and the Java binding gives it back to you as a `CompletableFuture<T>`:

```ts
/** @throws */
syncBlobsToFs: (path: string) => Promise<string>;
```

Your Go implementation is unchanged — it stays an ordinary blocking method, and the wrapper
supplies the goroutine. `@throws` and `@optional` compose with it.
See [`docs/api-contract.md` §7](./docs/api-contract.md#7-async-methods).

### Callbacks

A `@listener` interface runs the boundary the other way: you implement it, register it, and
the Go core calls it. There are **no function pointers in the C ABI** — the library queues
an invocation and the binding drains it on a daemon thread — which is what lets Java, Node
and a hand-written C caller share one mechanism.

```ts
/** @listener */
export interface Progress {
  onStep: (done: bigint, total: bigint) => void;
}

/** @singleton */
export interface Sync {
  /** @scoped */
  run: (target: string, progress: Progress) => void;
}
```

Your Go implementation just calls the interface it was handed. In Java:

```java
Sync.run("/data", (done, total) -> System.out.println(done + "/" + total));
```

A listener crosses as a registration the caller owns, so the general form is a token you
close — `try (var reg = Progress.register(impl)) { Sync.run("/data", reg); }`. `@scoped` is
you asserting the method does not keep the listener, which genffi cannot see for itself, and
in exchange the binding manages the registration and takes the interface directly.

A callback method returning `void` is fire-and-forget; one carrying `@throws` **answers back**,
and the library waits for it. Arguments cross under the mapping their own type already has — the
same allocator and the same freer a return value of that type would use — and an answer crosses
the other way, under the mapping a parameter has. See [callbacks](./docs/callbacks.md).

### Supported types

Basic: `boolean`, `number`, `int`, `bigint`, `string`, `Uint8Array`, `void`.
Arrays of the basic types (`string[]`, `number[]`, …) except `Uint8Array[]`, whose
elements would each need their own length. Custom (capitalized) types referencing other
model/API structs and enums.

Type mapping (API path):

| TS           | Go        | C ABI                            |
| ------------ | --------- | -------------------------------- |
| `boolean`    | `bool`    | `C.short`                        |
| `number`     | `float64` | `C.double`                       |
| `int`        | `int32`   | `C.int`                          |
| `bigint`     | `int64`   | `C.longlong`                     |
| `string`     | `string`  | `*C.char`                        |
| `Uint8Array` | `[]byte`  | `*C.char`                        |
| `T[]`        | `[]T`     | `*T` (+ a `<name>_length` field) |
| `Promise<T>` | `T`       | a `_Start`/`_Await` pair (async) |

> `int` has no TypeScript spelling of its own — declare the branded marker alias
> `export type int = number & { readonly __int: unique symbol };` inside `GenApi` once
> per file. The brand is required: a plain `type int = number` resolves back to `number`
> and is reported as **API012**.

> Binary payloads are length-safe: `Uint8Array` and `T[]` carry an explicit length
> across the boundary rather than relying on `strlen`, so values containing null bytes
> survive intact. Inbound params take a `<name>_length C.size_t`, returns take a
> `clen *C.size_t` out-parameter, and struct fields get a `<name>_length` companion.

---

## Defining a data model (`GenModel`)

Model types generate JSON Schema, Java records/interfaces, Go structs, and TS
validators. Polymorphism, constants, defaults, and hidden fields are expressed with
schema keywords surfaced as JSDoc/validation annotations:

| Keyword         | Meaning                                                                     |
| --------------- | --------------------------------------------------------------------------- |
| `interface`     | Marks a type as the namespace's interface (base type).                      |
| `discriminator` | Names the property used for polymorphic (`@JsonSubTypes`) dispatch in Java. |
| `optional`      | Field maps to `Optional<T>` (Java) / `*T` (Go).                             |
| `hide`          | Field is emitted as a `null`/hidden constant.                               |
| `default`       | Supplies a default applied in the generated constructor.                    |

Constants and enums are collected into dedicated `Consts` / `Enums` namespaces and
rendered per target (e.g. a Java `Identifiers` interface, Go `const` blocks).

> A model type **must be nested exactly one namespace deep** —
> `GenModel.<Ns>.<Type>`. A type declared directly under `GenModel` still reaches the
> JSON Schema, but the Java and Go model targets emit nothing for it. Full rules:
> [`docs/model-contract.md`](./docs/model-contract.md).

---

## Targets

| Target             | Output                                                                                                                                                | Maturity                                       |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| **JSON Schema**    | `schema.json`                                                                                                                                         | ✅ Stable — backbone of the model pipeline     |
| **Java model**     | Records, interfaces (Jackson `@JsonSubTypes` polymorphism), `Identifiers`                                                                             | ✅ Most complete data target                   |
| **Java binding**   | An FFM (Panama) caller for the shared library: records, enums, handles, folds, `Ffi`, and a `package-info.java` with the exact build and run commands | ✅ Compiled and run end to end; needs Java 22+ |
| **Go model**       | Structs, interfaces, constructors w/ defaults, consts, enums                                                                                          | ✅ Stable                                      |
| **Go api**         | Go `interface` definitions for the API                                                                                                                | ✅ Stable                                      |
| **Go CGo wrapper** | `package main` with `//export`ed C-ABI functions, C typedefs, handle tables, `InitLibrary`                                                            | ✅ The centerpiece                             |
| **Go stubs**       | Impl skeletons (`panic("not implemented yet")`) to fill in, rewritten or scaffolded once                                                              | ✅ Stable                                      |
| **Shared library** | A `Makefile` next to the wrapper that links it with `-buildmode=c-shared`, plus a `.gitignore` for its products                                       | ✅ Stable                                      |
| **TS validators**  | Ajv-based `validate.ts`                                                                                                                               | ✅ Runs; `ajv` is the consumer's to install    |
| **JS / N-API**     | _Currently a copy of the Go CGo wrapper_                                                                                                              | ❌ Incomplete — not real Node bindings yet     |

---

## Two patterns

There are two ways to shape the FFI surface. They are **conventions over the same
pipeline**, not separate modes — you choose by how you write your definitions.

### 1. Full API generation

Model a rich, strongly-typed surface as `GenApi` interfaces. Each method becomes its
own FFI-exported function, with structs, enums, handles, and errors marshaled across
the C ABI. Use this when you want the boundary itself to be typed and granular.

See [`examples/model.ts`](./examples/model.ts).

### 2. Command handler (single JSON function)

Collapse the FFI surface to **one** function, and move all the domain richness into the
**data model** as a discriminated union of commands carried as JSON:

```ts
namespace GenApi {
  /** @singleton */
  export interface CommandHandler {
    /** @throws */
    execute: (command: GenModel.Command.Base) => GenModel.Command.Base;
  }
}

namespace GenModel {
  export namespace Command {
    /**
     * @interface                     // marks the polymorphic base
     * @discriminator kind            // property that tells subtypes apart
     */
    export type Base = { kind: string };

    export type OpenStore = { kind: "OpenStore"; src: string };
    export type CloseStore = { kind: "CloseStore"; id: number };
  }
}
```

Your Go `Execute` receives a `model.Base`, switches on the `kind` discriminator, and
returns another one — genffi generates the `Unmarshal<Base>` that decodes it and the
`Marshal<Base>` that encodes the answer. Use this when you want a minimal, stable ABI (one
function that never changes shape) and prefer to evolve the protocol as versioned JSON.

> A `GenModel` type may be named as a parameter or return type of **any** `GenApi` method;
> it crosses as `char*` plus a `size_t`, and the marshaling is generated on both sides. See
> [`docs/api-contract.md`](./docs/api-contract.md#model-types).

See [`examples/command-model.ts`](./examples/command-model.ts).

### Beyond the two patterns

Handles, multi-level folds, interface inheritance, async methods, and API-only or
model-only inputs compose on top of either. The full catalogue, with the generated code
each one produces, is in [`docs/use-cases.md`](./docs/use-cases.md);
[`examples/fold-model.ts`](./examples/fold-model.ts) demonstrates the fold and handle
axes, and [`examples/data-model.ts`](./examples/data-model.ts) the model-only one.

## Try it

Five complete, runnable examples live in [`examples/`](./examples), indexed by
[`examples/README.md`](./examples/README.md). Each owns one story, so none of them
repeats a pattern or an axis another already shows:

```bash
npm run example            # typed service         → ./examples/gen
npm run example:command    # command handler       → ./examples/gen-command
npm run example:fold       # handles + folds       → ./examples/gen-fold
npm run example:data       # model only, no FFI    → ./examples/gen-data
npm run example:callback   # listeners (callbacks) → ./examples/gen-callback
```

Each builds the library, then generates whichever targets it configures — a good way to
see exactly what each annotation produces. All of them run with `strict: true`.

`examples/gen/` and `examples/gen-command/` are git-ignored; regenerate any time.
**`examples/gen-fold/` is committed**, because the docs link into it — a test fails if
it drifts from what the generators produce.

## Usage

Write a config next to your definitions file and run `genffi`:

```ts
// genffi.config.ts
import type { Config } from "genffi";

export default {
  source: "./defs.ts",
  outDir: "./gen",

  // Each target's directory defaults to its own key: gen/schema, gen/ts, gen/java,
  // gen/go. Presence of the key is what enables the generator — `{}` means "on, with
  // the defaults", and omitting it means off.
  schema: {},
  ts: {},
  java: { pkg: "com.example.model", api: {} },

  go: {
    pkgPrefix: "example",
    module: "github.com/example/blobstore",
    model: {},
    api: {},
    cgo: {}, // the C shared-library wrapper
    impl: {}, // stubs to implement
  },
} satisfies Config;
```

```bash
npx genffi                      # ./genffi.config.ts
npx genffi --dry-run --verbose  # what would change, without writing
```

`--strict` is **on by default** in the CLI, so a problem with the input stops the run
rather than generating from it. Paths in the config are resolved against the config
file's own directory, so it works from anywhere.

The config can also live at the bottom of the definitions file itself, in which case
`source` defaults to that file and `genffi defs.ts` is the whole setup — see
[`docs/cli.md`](./docs/cli.md) and [`examples/fold-model.ts`](./examples/fold-model.ts).

It is a TypeScript module rather than JSON because `java.hooks` and
`java.additionalClasses` are functions; genffi transpiles it with the `typescript` it
already ships.

### As a library

`generate()` is still exported, and is the right call when the config has to be
computed or when generation is one step of a larger script:

```ts
import { generate } from "genffi";

const { diagnostics, files } = generate({
  source: "./defs.ts",
  strict: true /* … */,
});
```

It takes the same object, with two differences: `source` is required, and `strict`
defaults to `false` so that a new rule can never break an existing build.

### Config reference

| Field     | Type                                                                              | Notes                                                                                                                                                                                                                                                       |
| --------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source`  | `string`                                                                          | The `.ts` file containing your `GenApi`/`GenModel` definitions. In a config file, defaults to that file.                                                                                                                                                    |
| `outDir`  | `string?`                                                                         | Root every target's `path` is resolved against. Default `.`.                                                                                                                                                                                                |
| `strict`  | `boolean?`                                                                        | Abort on a problem with the input. Default `false` for `generate()`, `true` for the CLI.                                                                                                                                                                    |
| `verbose` | `boolean?`                                                                        | Log per-file `UPDATED` / `NO CHANGES` / `LEFT ALONE`.                                                                                                                                                                                                       |
| `dryRun`  | `boolean?`                                                                        | Compare against disk and report, but write nothing.                                                                                                                                                                                                         |
| `schema`  | `{ path?, label? }?`                                                              | Emit JSON Schema.                                                                                                                                                                                                                                           |
| `ts`      | `{ path?, label? }?`                                                              | Emit Ajv validators, plus a `validate<Ns>` dispatcher for every namespace with a discriminated base.                                                                                                                                                        |
| `java`    | `{ pkg?, api?, path?, classSuffixes?, additionalClasses?, hooks?, jacksonPkg? }?` | Emit Java. `pkg` selects the `GenModel` records and `api` the `GenApi` binding — either alone is enough, so a model-free definitions file is fine. `hooks` and `additionalClasses` allow project-specific extension; `jacksonPkg` reaches a shaded Jackson. |
| `go`      | `GoCfg?`                                                                          | Emit Go. Sub-keys `mod` / `model` / `api` / `cgo` / `impl` each toggle their generator; `cgo` and `impl` need `api`. `mod` writes `go.mod`, `cgo.init` the factory you own, and `impl.scaffold` the skeletons — all three once, never rewritten.            |

`generate()` returns `{ diagnostics, files }` — everything wrong with the input whether
or not `strict` acted on it, and every file produced, marked `written`, `unchanged`,
`skipped` or `drifted`. Files are written only when their content changes, and a scaffold
is never rewritten at all — only reported when the definitions have moved past it.

Full reference, including path composition and the sub-target defaults:
[`docs/configuration.md`](./docs/configuration.md). Diagnostic codes:
[`docs/validation.md`](./docs/validation.md).

---

## Development

Requires Node >= 22.18 (see `engines.node` in `package.json`; CI pins `.nvmrc`).

```bash
npm run build        # tsdown: ESM bundle + rolled-up d.ts
npm run example      # build, then generate from examples/model.ts into examples/gen
npm run example:command  # build, then generate the command-handler example
npm run example:fold     # build, then generate the handles + folds example (committed output)
npm run example:data     # build, then generate the model-only example
npm test             # vitest (snapshot tests over fixtures)
npm run test:watch   # vitest in watch mode
npm run test:coverage    # vitest with v8 coverage
npm run snap         # update snapshots
npm run type:check   # tsc --noEmit
npm run lint         # oxlint --fix, then oxfmt (writes)
npm run lint:check   # oxlint --type-aware + oxfmt --check (CI, read-only)
```

Linting and formatting are handled by [oxc](https://oxc.rs): `oxlint`
(`.oxlintrc.json`) and `oxfmt` (`.oxfmtrc.json`). `lint:check` additionally runs
oxlint's **type-aware** rules via `oxlint-tsgolint`, which need real type
information and so catch things a syntax-only linter cannot — currently 12
warnings about values that may stringify to `[object Object]` in generated output.
Type-aware findings are warnings and do not fail the build.

`npm run build` also flags dependencies that are declared but never imported. In CI it
additionally packs the tarball and validates it with
[publint](https://publint.dev) and [attw](https://arethetypeswrong.github.io) — these
shell out to `npm pack`, so they are `ci-only` to keep local builds fast.

### Git hooks

[lefthook](https://lefthook.dev) runs the fast gates before a commit and the slow
ones before a push. It installs itself via the `prepare` script on `npm install`;
`lefthook.yml` holds the config.

| Hook         | Jobs                                 | Time  |
| ------------ | ------------------------------------ | ----- |
| `pre-commit` | oxlint, oxfmt `--check`, tsc, cspell | ~1.3s |
| `commit-msg` | commitlint                           | ~0.5s |
| `pre-push`   | vitest, build                        | ~3.9s |

Commit messages must be [conventional commits](https://www.conventionalcommits.org)
(`.commitlintrc.json`). `semantic-release` derives the version bump and the changelog
from them, so a malformed subject means a wrong release or no release at all —
`npm run cz` walks you through a conforming message interactively.

The hooks **check but never rewrite** your staged files — a failure tells you to run
`npm run lint` and re-stage, so a commit always contains exactly what you staged.

Note that lefthook hides unstaged changes while hooks run, so the checks see only
what is actually being committed. Because `tsc` and `cspell` are whole-project, a
partial commit that stages only some files of a larger change can legitimately fail
even though your editor looks clean — stage the rest, or skip with
`LEFTHOOK=0 git commit` / `git commit --no-verify`.

Tests live beside sources in `__tests__/` and are snapshot-based, driven by the
hand-built API fixtures in `src/__tests__/fixtures.ts`.

### Layout

```
src/
  index.ts            # generate(cfg) entrypoint + config types
  common/             # shared: type model (api.ts), lang mapping, schema helpers,
                      #   io, input validation (validate.ts)
  json-schema/        # JSON Schema extraction (GenModel)
  go/                 # model, api, cgo wrapper, stubs, lang/type mappings
  java/               # records, interfaces, identifiers
  js/                 # validators + (experimental) napi wrapper
docs/                 # the normative input contract — see Documentation, above
examples/
  model.ts            # full-API pattern definitions
  model.config.ts     #   its config (npm run example)
  command-model.ts    # command-handler pattern definitions
  command.config.ts   #   its config (npm run example:command)
  data-model.ts       # model-only definitions, no FFI
  data.config.ts      #   its config — hooks and additionalClasses (npm run example:data)
  fold-model.ts       # handles + multi-level folds, API-only — config included, in the
                      #   file itself (npm run example:fold)
  gen-fold/           # its generated output — committed, unlike the other three
```

## Known gaps

The JS/N-API target is the incomplete one — it still emits a copy of the Go CGo wrapper.
The accepted signature grammar is also narrow by design: `(a: T, b: U) => R` over basic and
declared types, with anything else reported rather than emitted.
See [Known limitations](./docs/known-limitations.md) for the consumer-facing list, with
symptoms and workarounds.

## License

MIT © Andreas Zahnen
