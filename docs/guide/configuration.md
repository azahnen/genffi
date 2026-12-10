# Configuration

The full reference for the configuration object — the same object whether you write it
in a config file for the [CLI](cli.md) or pass it to `generate()` yourself.
[Getting started § 2](getting-started.md#2-configure-the-targets) is the short version.

```ts
import type { Config } from "genffi";

export default {
  source: "./defs.ts",
  outDir: "./gen",

  schema: {},
  ts: {},
  java: { pkg: "com.example.model" },
  go: {
    pkgPrefix: "example",
    module: "github.com/example/blobstore",
    model: {},
    api: {},
    cgo: {},
    impl: {},
  },
} satisfies Config;
```

That config writes `gen/schema`, `gen/ts`, `gen/java` and `gen/go` — every target's
directory defaults to its own key, and every sub-package name above is its default too.
The equivalent library call is the same object with `strict` and `verbose` spelled out,
since those default differently there:

```ts
import { generate } from "genffi";

const { diagnostics, files } = generate({
  source: "./defs.ts",
  strict: true /* … */,
});
```

---

## Top level

| Field     | Type       | Notes                                                                                                                                                                                                                                             |
| --------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source`  | `string`   | **Required by `generate()`**; optional in a config file, where it defaults to the config module itself. Path to the one `.ts` file declaring `GenApi` / `GenModel`. A single file — imports are not followed for the model pass. **(CFG001–003)** |
| `outDir`  | `string?`  | Root every target's `path` is resolved against. Default `.`.                                                                                                                                                                                      |
| `strict`  | `boolean?` | Abort on the first stage that finds a problem. Default `false` for `generate()`, **`true` for the CLI**. See [validation](validation.md).                                                                                                         |
| `verbose` | `boolean?` | Print a per-file `UPDATED` / `NO CHANGES` / `EXISTS, LEFT ALONE` / `DRIFTED, LEFT ALONE` line under each target's label.                                                                                                                          |
| `dryRun`  | `boolean?` | Run every generator and compare against disk, but write nothing. The returned `files` still report what _would_ change.                                                                                                                           |
| `schema`  | `GenCfg?`  | JSON Schema.                                                                                                                                                                                                                                      |
| `ts`      | `TsCfg?`   | Ajv validators — and, with `ts.api`, the Node binding.                                                                                                                                                                                            |
| `java`    | `JavaCfg?` | Records, interfaces, `Identifiers` — and, with `java.api`, the FFM binding.                                                                                                                                                                       |
| `go`      | `GoCfg?`   | See below.                                                                                                                                                                                                                                        |

Every target is `GenCfg = { path?, label? }` at minimum. `label` is a display name used
in the `verbose` output and nothing else.

### Where paths resolve

`path` is resolved against `outDir`, and an absolute `path` ignores `outDir` entirely.
What `outDir` and `source` themselves resolve against depends on who is calling:

| Called by                | `source` / `outDir` are relative to                                         |
| ------------------------ | --------------------------------------------------------------------------- |
| `generate()`             | `process.cwd()`                                                             |
| the CLI, from the config | the **config file's own directory**, so a config works from anywhere        |
| the CLI, from a flag     | `process.cwd()` — `--source` was typed at a shell and completed against one |

### What `generate()` returns

```ts
{ diagnostics: Diagnostic[], files: { path, target, status }[] }
```

`diagnostics` is everything wrong with the input, whether or not `strict` acted on it.
`target` names the sub-target that emitted a file (`go.cgo`, `java.api`, …), and `status`
is one of four:

| `status`    | Meaning                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------- |
| `written`   | Content differed, so it was written. Under `dryRun`, _would_ be written.                          |
| `unchanged` | genffi generated the same bytes that were already there, so the file was not touched.             |
| `skipped`   | A [scaffold](#writing) that already exists. Left alone, and its content never compared.           |
| `drifted`   | A scaffold that exists **and has fallen behind the definitions**. Still left alone, now reported. |

### Generators are selected by key _presence_

`api: { pkg: "api" }` enables the Go API target; `api: {}` also enables it, with the
default package name. Omitting the key — or commenting it out — disables it. There are
no boolean switches, and an empty object is not "off".

**At least one target must be configured (CFG004)**, and because every Go generator hangs
off a sub-key, **a `go` block must select at least one of them (CFG011)**. `java` works
the same way across its two halves: `pkg` selects the model records, `api` the binding,
and a block selecting neither is **CFG006**.

---

## `go`

| Field       | Type          | Notes                                                                                                                                     |
| ----------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `module`    | `string`      | **Required.** Your Go module path; interpolated into the generated imports. **(CFG007)**                                                  |
| `path`      | `string?`     | Root for every Go file, under `outDir`. Default `go`.                                                                                     |
| `pkgPrefix` | `string?`     | Prepended to each sub-target's package. Omit it — or use `""` — to generate straight into the module root.                                |
| `label`     | `string?`     | Display name for `verbose`.                                                                                                               |
| `mod`       | `GoModCfg?`   | `go.mod` at the module root, [written once](#mod--the-module-file). `mod: {}` is enough.                                                  |
| `model`     | `GoModelCfg?` | Structs, constructors, consts, enums. From `GenModel`. Default pkg `model`.                                                               |
| `api`       | `GoPkgCfg?`   | Go interface definitions. From `GenApi`. Default pkg `api`.                                                                               |
| `cgo`       | `GoCgoCfg?`   | The `//export`ed C-ABI wrapper, the `Makefile` that links it and a `.gitignore` for what that leaves behind. Default pkg `internal/clib`. |
| `impl`      | `GoImplCfg?`  | Implementation stubs that `panic("not implemented yet")`. Default pkg `impl`.                                                             |

### `mod` — the module file

`mod: {}` writes `go.mod` at the Go target's own directory, which is the **module root**:
`go.module` is what an import is built from — `<module>/<pkgPrefix><pkg>` — so the package
tree hangs off exactly there.

| Field     | Type      | Notes                                          |
| --------- | --------- | ---------------------------------------------- |
| `version` | `string?` | The `go` directive. Default `1.24`, see below. |

```go
module github.com/example/blobstore

go 1.24
```

Two directives and nothing else — the emitted Go imports this module and the standard
library, and nothing more, so a `require` would be an invention. `1.24` is not a guess
either: it is the version genffi's own toolchain suites compile every fixture under, so it is
the one the generated code is known to build with.

A [scaffold](#writing), like the two above: written when absent, then yours. `go mod tidy`
and every `require` you add survive, because genffi never writes it a second time — and the
Go toolchain keeps the banner across a tidy, which `go-build.test.ts` relies on by compiling
this exact file for every fixture. Renaming `go.module` in your config is reported as
[drift](#drift), which is the case this fingerprint earns its keep on: every generated import
changes and a frozen `go.mod` would go on declaring the old path, failing the build with an
error that says nothing about the rename.

> Only for a tree that is its **own** module. Generating into a directory inside an existing
> module writes a _nested_ one, which the parent then excludes — genffi does not look for a
> `go.mod` above its output directory, so that is yours to know.

### `model.filePrefixes`

`GoModelCfg` is `GoPkgCfg` plus one field:

| Field          | Type                      | Notes                                                    |
| -------------- | ------------------------- | -------------------------------------------------------- |
| `filePrefixes` | `Record<string, string>?` | Namespace → filename prefix, e.g. `{ Command: "cmd-" }`. |

It sits on `model` because the model emitter is the only thing that reads it.

### `impl.scaffold` — the skeletons, written once

`GoImplCfg` is `GoPkgCfg` plus one field:

| Field      | Type       | Notes                                                                      |
| ---------- | ---------- | -------------------------------------------------------------------------- |
| `scaffold` | `boolean?` | Write `impl.go` once instead of rewriting `gen.go` every run. Default off. |

Unset — the default — the target writes `<impl.pkg>/gen.go` on every run: every method
`panic`s, and the file is the **inventory** of what `GenApi` declares and nobody has
implemented. You implement in a package of your own and read this one.

`scaffold: true` inverts that. The skeletons go to `<impl.pkg>/impl.go`, [written
once](#writing) and yours from then on — fill the methods in where they are. The rewrite
was doing real work, though, so the scaffolded form has to replace it, and it does with one
line per interface:

```go
var _ api.Stores = (*Stores)(nil)

type Stores struct {
}
```

Add a method to `GenApi` and that line stops compiling — `*Stores does not implement
api.Stores (missing method List)`. The missing method is reported by the **compiler**, by
name, instead of appearing in a file you have to diff. Every `@handle` and `@fold` type gets
a pin too, because those are the ones nothing else in a generated tree ever holds as an
`api.X`. Drop a section you do not implement here, and drop its pin with it.

The pins answer "have you implemented everything". [Drift](#drift) answers the coarser
question they cannot — whether the file is still the one genffi would write — which is what a
_renamed_ or removed interface needs: a pin can only turn that into an error about a symbol
nobody declares.

> **Migrating** is `git mv gen.go impl.go`, then setting the flag. `write()` only asks
> whether the file exists, so everything you had filled in survives and is never touched
> again. Without the rename you get both files, declaring the same types twice, and the
> package stops compiling.
>
> The renamed file keeps its old `DO NOT EDIT` banner and so carries no fingerprint, which
> means no drift reporting until you replace the banner with a scaffolded one — or delete the
> file once, having moved your code out, to get a fresh scaffold.

### `cgo` and `impl` require `api` **(CFG008)**

Both are only read inside the `api` branch, because both import the generated API
package. Configure either without `api` and **nothing is emitted for either** — no
error, no files.

`model` is independent of all three.

### `cgo.lib`, `cgo.factory` and `cgo.init`

`GoCgoCfg` is `GoPkgCfg` plus three fields:

| Field     | Type       | Notes                                                                                                                                                         |
| --------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lib`     | `string?`  | Library name without the platform's `lib` prefix or extension. Defaults to the last segment of `module`, so `github.com/example/blobstore` gives `blobstore`. |
| `factory` | `string?`  | The function `InitLibrary` calls for every `@singleton`. Default `NewInit`, giving `var init cInit = clib.NewInit()`.                                         |
| `init`    | `boolean?` | Scaffold that function into `<cgo.pkg>/init.go`, **once**. Default off — see below.                                                                           |

`factory` names a function in **your** code, so it is configurable for a project whose
convention is `Bootstrap()` or `Provide()`. Only the name: the `clib.` qualifier is the
package genffi emitted the wrapper next to, and the `cInit` interface it must satisfy is
generated from the api. See [the api contract](api-contract.md#4-lifecycle-tags).

### `cgo.init` — the scaffolded factory

`init: true` writes `<cgo.pkg>/init.go`: one getter per `@singleton`, returning
`impl.New<Interface>()` when [`go.impl`](#go) is configured and `panic`ing with a `TODO`
when it is not.

```go
// Scaffolded by genffi. Yours to edit.
package clib

import (
	api "github.com/example/blobstore/example/api"
	impl "github.com/example/blobstore/example/impl"
)

type initStub struct{}

func (initStub) Stores() api.Stores { return impl.NewStores() }

func NewInit() initStub { return initStub{} }
```

One of three files genffi writes and does not own:

- **Written once.** Every later run finds it and leaves it alone, however far it has
  diverged — `skipped` in `files`, `EXISTS, LEFT ALONE` under `verbose`. Delete it to get
  the scaffold back.
- **Reported when it falls behind.** See [drift](#drift), below.
- **No `DO NOT EDIT` banner**, unlike every other generated file, because editing it is
  the point. `go vet` and `golangci-lint` therefore treat it as ordinary source, which is
  what it becomes.
- It cannot be finished for you: the wiring is the one place naming your own constructors,
  and `go.impl`'s stubs — which the scaffold points at to begin with — `panic` and are
  rewritten on every run.

**Off by default**, and not because the file is optional: `InitLibrary` always calls it. A
project that already has its factory in that package under any other filename would get a
second declaration of `NewInit` and stop compiling, and genffi does not read your package
to find out. Turn it on for a new project, or after moving your factory to `init.go`.

It is what the emitted `<cgo.pkg>/main/Makefile` builds and what a foreign caller passes
to `System.loadLibrary` or `dlopen` — and [`java.api`](#java) picks it up by default, so
the two sides cannot drift apart. See [the Java binding](java-binding.md#building-the-library).

### Path composition

```
<outDir>/<go.path>/<pkgPrefix>/<subPkg with dots → slashes>/<filename>.go
```

- `pkgPrefix` and the sub-target `pkg` are joined with `/`; an omitted or empty
  `pkgPrefix` drops the segment.
- Dots in a package name become directory separators.
- **Filenames are lowercased**, and prefixed via `filePrefixes` when the namespace
  matches. Two model types differing only in case therefore collide on one file.
- The CGo wrapper is written to `<cgo.pkg>/main/clib.go` — it is `package main`, since a
  C shared library needs one.

With the config at the top of this page:

```
gen/go/example/model/storeconfig.go
gen/go/example/api/gen.go
gen/go/example/internal/clib/main/clib.go
gen/go/example/impl/gen.go
```

[`examples/gen-fold/`](../../examples/gen-fold) is the committed worked example of exactly
this layout.

---

## `java`

| Field               | Type               | Notes                                                                                     |
| ------------------- | ------------------ | ----------------------------------------------------------------------------------------- |
| `pkg`               | `string?`          | Java package for the `GenModel` records — **and the switch that selects them**.           |
| `path`              | `string?`          | Root for every Java file, under `outDir`. Default `java`.                                 |
| `classSuffixes`     | `string[]?`        | Namespaces whose name is appended to each class, so `Command.Open` becomes `OpenCommand`. |
| `additionalClasses` | `ClassGenerators?` | Extra generators appended to the output.                                                  |
| `hooks`             | `Hooks?`           | `onNamespace` / `onClass` for project-specific extension.                                 |
| `jacksonPkg`        | `string?`          | Package the Jackson annotations are imported from. Default `com.fasterxml.jackson`.       |
| `api`               | `JavaApiCfg?`      | The `GenApi`-driven FFM binding. From `GenApi`, unlike everything above it.               |

Output goes to `<outDir>/<java.path>/<pkg as directories>/<Type>.java`.

### The two halves

`java` is the one target fed by **both** extraction passes, and each half is selected on
its own:

| Config                                  | Emits                                      |
| --------------------------------------- | ------------------------------------------ |
| `{ pkg: "com.example.model" }`          | the `GenModel` records                     |
| `{ pkg: "com.example.model", api: {} }` | both, into `com.example.model` and `….api` |
| `{ api: { pkg: "com.example.api" } }`   | the `GenApi` binding alone                 |
| `{}`                                    | nothing — reported **(CFG006)**            |

A **model-free build is a real configuration**, because the api half has its own extraction
pass: leave `pkg` out and name the binding's package explicitly, since `<java.pkg>.api` then
has nothing to derive it from **(CFG012)**.

### `java.jacksonPkg` — for a shaded Jackson

A polymorphic base (`@interface` + `@discriminator`) becomes a Jackson `@JsonSubTypes`
interface, and those annotations have to be imported from wherever the consuming project
actually has them:

```ts
java: { pkg: "com.example.model", jacksonPkg: "shadow.com.fasterxml.jackson" }
```

The default is the real package, `com.fasterxml.jackson`. Set it only if you shade — and
note that a wrong value fails at `javac`, not here: genffi writes the import it is told to.
A model with no polymorphic base imports nothing and never reads this.

### `java.api` — the FFM binding

Everything else under `java` comes from `GenModel`. This one comes from `GenApi`, and is
the consumer side of the same boundary the CGo wrapper exports. It needs **Java 22 or
later**; the records above still compile on 17.

| Field | Type      | Notes                                                                                                                                        |
| ----- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `pkg` | `string?` | Defaults to `<java.pkg>.api`, and is **required without one (CFG012)**. Setting it equal to `java.pkg` is reported **(CFG010)** — see below. |
| `lib` | `string?` | Defaults to [`go.cgo.lib`](#go), then to the last segment of `go.module`, then to `genffi`.                                                  |

The two halves default to **different packages** because the namespaces are independent:
nothing stops `GenModel` and `GenApi` from each declaring a `Status`, and both would write
`<pkg>/Status.java`, the second silently overwriting the first. Point them at one package
only if you know the names cannot collide.

The emitted package includes a **`package-info.java`** carrying the three commands this
binding needs — `make shared`, `javac --release 22`, and the `java` invocation with
`--enable-native-access` and the library path — with **this** project's library name and
package already substituted. It is the Java-side counterpart of the CGo target's `Makefile`:
the same knowledge, in the file Java has for the purpose.

See [the Java binding](java-binding.md) for what is emitted and what it requires at
runtime.

---

## `ts`

| Field   | Type        | Notes                                                                   |
| ------- | ----------- | ----------------------------------------------------------------------- |
| `path`  | `string?`   | Directory for every TypeScript file, under `outDir`. Default `ts`.      |
| `label` | `string?`   | Display name for `verbose`.                                             |
| `api`   | `TsApiCfg?` | The `GenApi`-driven Node binding. From `GenApi`, unlike the validators. |

Like `java`, `ts` has two halves, and `api` decides which are emitted:

| Config                       | Emits                                  |
| ---------------------------- | -------------------------------------- |
| `{}`, with `schema`          | `validate.ts`                          |
| `{ api: {} }`, with `schema` | both, side by side in one directory    |
| `{ api: {} }`, no `schema`   | the Node binding alone                 |
| `{}`, no `schema`            | nothing useful — reported **(CFG009)** |

### The validators

One `validate.ts` is written to `path`.

Every namespace whose `@interface` base carries a `@discriminator` gets a
`validate<Ns>(data)` dispatcher; a namespace of plain data types gets per-type validators
and no dispatcher, which is the ordinary case and is not reported. See
[the model contract](model-contract.md#5-dispatchers).

**The validators require `schema` (CFG009).** They read the schema at runtime, so the
schema target has to write it. A `ts` with `api` and no `schema` emits the binding alone and
is not reported. The import specifier is computed from the two
resolved directories, which means they may sit anywhere relative to each other:

| `schema` resolves to | `ts` resolves to | emitted import            |
| -------------------- | ---------------- | ------------------------- |
| `gen/schema`         | `gen/ts`         | `"../schema/schema.json"` |
| `gen`                | `gen`            | `"./schema.json"`         |
| `gen/ts/schema`      | `gen/ts`         | `"./schema/schema.json"`  |

### `ts.api` — the Node binding

The validators come from `GenModel`. This one comes from `GenApi`, and is the Node-side
counterpart of [`java.api`](#javaapi--the-ffm-binding): a koffi binding to the shared library
the CGo wrapper becomes. It needs Node 22.18 or later, and `koffi` in the consuming project.

| Field | Type      | Notes                                                                                       |
| ----- | --------- | ------------------------------------------------------------------------------------------- |
| `lib` | `string?` | Defaults to [`go.cgo.lib`](#go), then to the last segment of `go.module`, then to `genffi`. |

It writes `api.ts`, `ffi.ts`, `runtime.ts` and, when the api has an async method or a
listener, `worker.ts`, all into `ts.path` next to `validate.ts`. The file names cannot clash.

`lib` resolves exactly as `java.api.lib` does, through one shared function, so the Java and
the Node binding cannot load different files.

A signature naming a `GenModel` type makes the binding import it from the definitions file,
so that file has to say `export namespace GenModel` **(NODE002)**. See
[the Node binding](node-binding.md) for what is emitted and what it requires at runtime.

---

## Writing

Files are written **only when their content changes**, so a re-run that produces
identical output touches nothing and `verbose` reports `NO CHANGES`.

**Scaffolds** are the exception, and only when you ask for one:
[`go.mod`](#mod--the-module-file), [`go.cgo.init`](#cgoinit--the-scaffolded-factory) and
[`go.impl.scaffold`](#implscaffold--the-skeletons-written-once) are written when absent and
never compared afterwards — `skipped` in `files`, `EXISTS, LEFT ALONE` under `verbose`, and
counted separately in the CLI's summary line. What a re-run may still say about one is that
it has [drifted](#drift). Both are files whose purpose is to be filled in, and both say so in
place of `DO NOT EDIT`:

```
// Scaffolded by genffi. Yours to edit.
```

Each target is written as it completes, so a failure part-way through leaves the
earlier targets' files on disk. Under `strict`, input problems are reported before any
writing starts.

### Drift

A scaffold is never rewritten, which leaves one question it still has to be able to answer:
**is this still the file genffi would write today?** Fill in a method and the answer is yes —
you changed the body, not the shape. Rename an interface in `GenApi` and the answer is no,
and nothing on disk would say so.

So each scaffold's banner ends with a fingerprint of the code genffi generated beneath it:

```
// genffi:scaffold 1fd0f270c6c3
```

Later runs compare that against the fingerprint of the scaffold they _would_ write — so the
comparison is generated-to-generated, and your edits are never part of it. When the two
differ, the file comes back `drifted` instead of `skipped`, `verbose` says
`DRIFTED, LEFT ALONE`, and the CLI names the file on stderr:

```
genffi: 1 scaffold has fallen behind the definitions and was left alone:

  - gen-fold/example/internal/clib/init.go

Move it aside and re-run to get the current version, then merge your code back in.
```

The file is still not touched, and the exit code is still `0`: the file is yours, genffi did
what it promised, and a build that opted into a scaffold did not ask to be failed by one.

Two consequences worth knowing:

- **A file with no fingerprint reports nothing.** That is the case after the `gen.go` →
  `impl.go` migration below, or if you delete the line — deliberately, because genffi never
  saw the original and would be guessing. Delete the file once to get a fingerprinted
  scaffold back.
- **A genffi upgrade that changes the skeletons drifts every scaffold**, once. That is not a
  false positive: your copy really does predate the current shape. Rewording the banner does
  not, because the fingerprint covers the body only.

### Everything genffi writes says so

Every emitted file opens with the same sentence, so nothing genffi owns can be mistaken
for hand-written code — and so a re-run cannot quietly discard someone's edits without
having warned them:

```
// Code generated by genffi. DO NOT EDIT.
```

The wording is the **machine-readable** one: Go requires a line matching
`^// Code generated .* DO NOT EDIT\.$` ahead of the package clause, and `go vet`,
`golangci-lint`, coverage tooling and most review tools key on that exact pattern to
skip the file. The same line is used in Java and in the emitted `validate.ts`, `#` for
the `Makefile`, and — JSON having no comments — a root `$comment` in `schema.json`,
which is a standard draft-07 annotation that validators ignore.

Three deliberate exceptions:

- the **Go implementation stubs** carry the banner _and_ a note beneath it. They are the
  one target you are invited to fill in, but `write()` still rewrites them whenever the
  api changes, so both halves have to be said: implement the api package in a file of
  your own and keep `impl/gen.go` as the list of what is still missing.
- a **scaffold** — `go.mod`, `go.cgo.init`, or the stubs under `go.impl.scaffold` — carries
  `// Scaffolded by genffi. Yours to edit.` instead. It is written once and then belongs to
  you, so claiming otherwise would mislead the reader, and telling `go vet` and
  `golangci-lint` to skip a file you maintain by hand would be worse.
- **`java.additionalClasses`** content is passed through byte-identically, in both its
  verbatim and its generator form. genffi decides where that file lands, not what it
  says, so it does not sign it. Emit your own banner if you want one.
