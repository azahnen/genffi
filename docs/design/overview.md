# Architecture

How a `.ts` definitions file becomes code in four other languages: the two extraction
passes, the stage order that runs them, the module layout, and the shared machinery every
target hangs off.

Read this before changing a generator. [decisions](decisions.md) covers why the shapes are
what they are, [invariants](invariants.md) what a change must not break, and
[enforcement](enforcement.md) which source and which test pin each documented rule.

---

## Two extraction passes

genffi reads the same file twice, because behavior and data are described differently and no
single reader serves both.

| Pass      | Source construct                | Mechanism                                        | Feeds                                                     |
| --------- | ------------------------------- | ------------------------------------------------ | --------------------------------------------------------- |
| **Model** | `GenModel.*` types/enums/consts | `typescript-json-schema`                         | JSON Schema, Java model, Go model, Ajv                    |
| **API**   | `GenApi.*` interfaces           | a TypeScript compiler AST walk (`analyzeSource`) | Go api, CGo wrapper, Go stubs, Java binding, Node binding |

The model pass wants JSON Schema semantics — `$ref`, `anyOf`, annotations as keywords — and a
schema generator already produces exactly that. The API pass wants signatures, JSDoc tags and
declaration order, none of which survive a schema. So each pass uses the tool that keeps what
it needs, and the two meet in exactly one place: a `GenModel` type named in a `GenApi`
signature, which crosses the boundary as JSON.

`analyzeSource` (`src/common/api.ts`) builds one `ts.Program`, hands the checker to `analyze`,
and returns both the extracted `ApiType` — interfaces, structs, enums, markers — and the
compiler's own diagnostics for the source file. Signatures come from `getSignaturesOfType`
rather than from a printed type; see
[invariants](invariants.md#signatures-are-read-through-the-checker-never-off-the-printed-type).

---

## The stage order in `generate()`

`src/index.ts` is the whole pipeline, and the order of the first three steps is load-bearing
rather than tidy. Each stage's rules assume the previous one held, so there is no point
reporting an empty `GenApi` when the source path does not exist, or an unknown type when the
file does not typecheck. Within a stage everything is collected: a config with four problems
reports all four.

1. **`validateCfg`** — the config object. Returns early on a problem; nothing downstream is
   meaningful without a readable source path.
2. **`analyzeSource` + `validateTsDiagnostics`** — the compiler's own errors, **before the
   schema pass**. `typescript-json-schema` builds its generator with `ignoreErrors` off, so a
   source that does not typecheck makes it return null and genffi throws
   `Failed to create schema generator` with no code, file or line. Running this gate first is
   what makes that throw unreachable.
3. **`generateJsonSchema`** — the model pass. Its result is both an emitted target and the
   input the model validators read.
4. **`validateApi` + `validateModel`** — the input rules, collected together. Unlike the two
   gates above, this one does not return early: without `strict` the diagnostics are reported
   and generation continues.
5. **The targets**, each emitted as it completes — schema, ts (validators, then the Node
   binding), java (model half, then api half), go (`mod`, `model`, `api`, and inside the api branch `cgo` and `impl`).

Because each target is written as it finishes, a failure part-way through leaves the earlier
targets' files on disk. Under `strict` the input problems are all reported before any writing
starts, which is what makes that acceptable.

Two things are resolved once, ahead of the sub-targets that need them, so that no two
emitters can derive them differently: the Go model package path (`pkgModel`, imported by the
api, the wrapper and the stubs alike) and the `dataNs` list, which is every schema namespace
minus the reserved `Consts` and `Enums`.

---

## Module layout

```
src/
  index.ts            # generate(cfg): the stage order above, plus the public config types
  cli.ts              # config discovery, transpilation, flag handling
  config.ts           # loading a TypeScript config module in-process
  common/             # everything more than one target needs
    api.ts            #   the API extraction pass and the type model (ApiType, InterfaceType…)
    validate.ts       #   every input rule and every diagnostic code
    lang.ts           #   the language-neutral half of type mapping: typeToLang, bridgeToLang, foldOrder
    c.ts              #   the C type mapping and the C ABI's own spellings
    clayout.ts        #   struct size, alignment and field offsets
    exports.ts        #   exportsOf: the flat list of C exports an api implies
    generated.ts      #   the banner, the scaffold marker, the fingerprint
    io.ts             #   write(): content comparison, once-only files, status reporting
    schema.ts         #   schema helpers shared by the model targets
  json-schema/        # the model extraction pass and the schema target
  go/                 # model, api, cgo wrapper, stubs, Makefile — plus lang.ts, the Go mapping
  java/               # model records and identifiers (data.ts, index.ts), the FFM binding (api.ts, ffi.ts), lang.ts
  js/                 # the Ajv validators (index.ts), the Node binding (api.ts, ffi.ts, runtime.ts, and the emitted worker.ts), shapes.ts (where `bigint`s sit in a model type), lang.ts
```

The rule that keeps this from drifting: **one type mapping per target language, living with
the emitter that uses it** — `common/c.ts`, `go/lang.ts`, `java/lang.ts`, all reached through
`typeToLang`, and `js/lang.ts` for the Node binding. A second mapping anywhere else does not duplicate the first, it
[disagrees with it](invariants.md#one-type-mapping-per-target-language-and-it-lives-with-its-emitter).

---

## How a target is wired

Three shared walks stand between the extracted `ApiType` and any emitter:

- **`typeToLang` / `valueToLang`** (`common/lang.ts`) — one TypeScript type to one target
  spelling, through the `LangMapper` that target supplies. A `GenModel` type is routed through
  `toModel` **ahead of** the capitalized-name `toCustom` fall-through, and a mapper with no
  `toModel` throws rather than emitting `C.GenModel.Command.Base`.
- **`exportsOf`** (`common/exports.ts`) — the flat list of C exports an api implies, with the
  handle index, the fold chain, the out-parameters and the `_Start`/`_Await` split already
  worked out. The Java binding and the CGo wrapper both consume it, which is what keeps the
  two sides of one boundary from disagreeing about a signature.
- **`bridgeToLang`** (`common/lang.ts`) — the walk that turns interfaces into per-method
  bridging code, carrying the `Special` state where a `@fold` chain's replayed prologue
  accumulates.

**`foldOrder`** orders interfaces producers before the folds they produce. `exportsOf` calls it,
and so does the walk in `go/cgo.ts` that feeds `bridgeToLang`; `bridgeToLang` itself does not.
Any new walk that touches folds has to as well: the chain is recorded when the
producing method is visited and read back when the folded interface's methods are emitted, so
source order reads a chain that has not been recorded yet.

### The pieces no signature produces

Three parts of the generated output correspond to no method in the definitions file, and are
emitted once when something needs them:

| Runtime             | Emitted when           | Shape                                                                                  |
| ------------------- | ---------------------- | -------------------------------------------------------------------------------------- |
| The handle tables   | any `@handle` exists   | one slice per type behind a `sync.RWMutex`, indices never recycled                     |
| The future registry | any method is async    | `Ffi_WaitAny`, `Future_Poll`, `Future_Free`, `Future_Count`, ids reported once         |
| The callback queue  | any `@listener` exists | `Callback_Register`/`Next`/`Unregister`/`Shutdown`/`Count`, plus a per-method accessor |

Above them, on the consumer side, the Java binding runs at most two daemon threads —
`genffi-upcall` for callbacks and `genffi-await` for futures — plus two pools,
`genffi-collect` for future completion and `genffi-answer` for two-way callbacks. Which
concern gets which thread is not an optimization; see
[decisions § one drain per concern](decisions.md#one-drain-per-concern).

---

## The write path

Every generator returns a `Result` — a name and a list of `File`s — and `write()`
(`common/io.ts`) is the only thing that touches the disk. It decides four outcomes:

| Status      | When                                                                   |
| ----------- | ---------------------------------------------------------------------- |
| `written`   | the content differs from what is on disk (or would, under `dryRun`)    |
| `unchanged` | genffi produced the same bytes, so the file was not touched            |
| `skipped`   | a `File.once` that already exists — left alone, content never compared |
| `drifted`   | a `File.once` that exists and whose fingerprint no longer matches      |

Three markers in `common/generated.ts` carry the policy:

- **`GENERATED`** — `Code generated by genffi. DO NOT EDIT.`, the exact string Go tooling
  matches on. Applied by each emitter rather than centrally, so a new emitter has to opt in
  and a tree-wide test catches one that forgets.
- **`SCAFFOLD`** — `Scaffolded by genffi. Yours to edit.`, for the three files genffi writes
  once and does not own (`go.mod`, `go.cgo.init`, `go.impl.scaffold`). Telling `go vet` to skip
  a file the consumer maintains would be worse than saying nothing.
- **`FINGERPRINT`** — a hash of the generated **body**, compared against the fingerprint of
  the scaffold genffi _would_ write now. Hashing the rendered file would drift every copy when
  the banner prose changed; comparing against disk would report every filled-in method body.

The consumer-visible half of all this is in
[configuration § Writing](../guide/configuration.md#writing); the rules that keep it correct
are in [invariants § Generated-file policy](invariants.md#generated-file-policy).

---

## The CLI

`cli.ts` adds config discovery and transpilation and nothing else — it calls the same
`generate()` a library consumer calls, so nothing about the output depends on which entry point
was used. The one behavioral difference is that `strict` defaults **on** in the CLI and **off**
in `generate()`.

The config is a TypeScript module because `java.hooks` and `java.additionalClasses` are
functions. `config.ts` transpiles it in-process through a
[module hook](https://nodejs.org/api/module.html#moduleregisterhooksoptions) using the
`typescript` genffi already depends on — Node's own type stripping is strip-only and rejects
`namespace` and `enum`, which every definitions file is made of.
