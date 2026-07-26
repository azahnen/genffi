# Configuration

The full reference for the configuration object — the same object whether you write it
in a config file for the [CLI](cli.md) or pass it to `generate()` yourself. The
[README's table](../README.md#config-reference) is the short version.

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
| `verbose` | `boolean?` | Print a per-file `UPDATED` / `NO CHANGES` line under each target's label.                                                                                                                                                                         |
| `dryRun`  | `boolean?` | Run every generator and compare against disk, but write nothing. The returned `files` still report what _would_ change.                                                                                                                           |
| `schema`  | `GenCfg?`  | JSON Schema.                                                                                                                                                                                                                                      |
| `ts`      | `GenCfg?`  | Ajv validators.                                                                                                                                                                                                                                   |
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
`files` is every file the run produced, each `written` or `unchanged` — the comparison
happens either way, because a file whose content has not changed is not rewritten.
`target` names the sub-target that emitted it (`go.cgo`, `java.api`, …).

### Generators are selected by key _presence_

`api: { pkg: "api" }` enables the Go API target; `api: {}` also enables it, with the
default package name. Omitting the key — or commenting it out — disables it. There are
no boolean switches, and an empty object is not "off".

**At least one target must be configured (CFG004)**, and because every Go generator hangs
off a sub-key, **a `go` block must select at least one of them (CFG011)**.

---

## `go`

| Field       | Type          | Notes                                                                                                      |
| ----------- | ------------- | ---------------------------------------------------------------------------------------------------------- |
| `module`    | `string`      | **Required.** Your Go module path; interpolated into the generated imports. **(CFG007)**                   |
| `path`      | `string?`     | Root for every Go file, under `outDir`. Default `go`.                                                      |
| `pkgPrefix` | `string?`     | Prepended to each sub-target's package. Omit it — or use `""` — to generate straight into the module root. |
| `label`     | `string?`     | Display name for `verbose`.                                                                                |
| `model`     | `GoModelCfg?` | Structs, constructors, consts, enums. From `GenModel`. Default pkg `model`.                                |
| `api`       | `GoPkgCfg?`   | Go interface definitions. From `GenApi`. Default pkg `api`.                                                |
| `cgo`       | `GoCgoCfg?`   | The `//export`ed C-ABI wrapper, plus the `Makefile` that links it. Default pkg `internal/clib`.            |
| `impl`      | `GoPkgCfg?`   | Implementation stubs that `panic("not implemented yet")`. Default pkg `impl`.                              |

### `model.filePrefixes`

`GoModelCfg` is `GoPkgCfg` plus one field:

| Field          | Type                      | Notes                                                    |
| -------------- | ------------------------- | -------------------------------------------------------- |
| `filePrefixes` | `Record<string, string>?` | Namespace → filename prefix, e.g. `{ Command: "cmd-" }`. |

It sits on `model` because the model emitter is the only thing that reads it. At the
outer level it was a _required_ field that three of the four sub-targets ignored, so
every config carried a `filePrefixes: {}` that did nothing.

### `cgo` and `impl` require `api` **(CFG008)**

Both are only read inside the `api` branch, because both import the generated API
package. Configure either without `api` and **nothing is emitted for either** — no
error, no files.

`model` is independent of all three.

### `cgo.lib` and `cgo.factory`

`GoCgoCfg` is `GoPkgCfg` plus two fields:

| Field     | Type      | Notes                                                                                                                                                         |
| --------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lib`     | `string?` | Library name without the platform's `lib` prefix or extension. Defaults to the last segment of `module`, so `github.com/example/blobstore` gives `blobstore`. |
| `factory` | `string?` | The function `InitLibrary` calls for every `@singleton`. Default `NewInit`, giving `var init cInit = clib.NewInit()`.                                         |

`factory` names a function in **your** code — the one thing the CGo target requires you to
write — so it is configurable for a project whose convention is `Bootstrap()` or
`Provide()`. Only the name: the `clib.` qualifier is the package genffi emitted the wrapper
next to, and the `cInit` interface it must satisfy is generated from the api. See
[the api contract](api-contract.md#4-lifecycle-tags).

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

> `Enforced by:` `src/go/shared.ts` (`generateFile`, `getName`), `src/index.ts` ·
> [`examples/gen-fold/`](../examples/gen-fold)

---

## `java`

| Field               | Type               | Notes                                                                                     |
| ------------------- | ------------------ | ----------------------------------------------------------------------------------------- |
| `pkg`               | `string`           | **Required.** Java package for the emitted types. **(CFG006)**                            |
| `path`              | `string?`          | Root for every Java file, under `outDir`. Default `java`.                                 |
| `classSuffixes`     | `string[]?`        | Namespaces whose name is appended to each class, so `Command.Open` becomes `OpenCommand`. |
| `additionalClasses` | `ClassGenerators?` | Extra generators appended to the output.                                                  |
| `hooks`             | `Hooks?`           | `onNamespace` / `onClass` for project-specific extension.                                 |
| `jacksonPkg`        | `string?`          | Package the Jackson annotations are imported from. Default `com.fasterxml.jackson`.       |
| `api`               | `JavaApiCfg?`      | The `GenApi`-driven FFM binding. From `GenApi`, unlike everything above it.               |

Output goes to `<outDir>/<java.path>/<pkg as directories>/<Type>.java`.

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

| Field | Type      | Notes                                                                                              |
| ----- | --------- | -------------------------------------------------------------------------------------------------- |
| `pkg` | `string?` | Defaults to `<java.pkg>.api`. Setting it equal to `java.pkg` is reported **(CFG010)** — see below. |
| `lib` | `string?` | Defaults to [`go.cgo.lib`](#go), then to the last segment of `go.module`, then to `genffi`.        |

The two halves default to **different packages** because the namespaces are independent:
nothing stops `GenModel` and `GenApi` from each declaring a `Status`, and both would write
`<pkg>/Status.java`, the second silently overwriting the first. Point them at one package
only if you know the names cannot collide.

See [the Java binding](java-binding.md) for what is emitted and what it requires at
runtime.

---

## `ts`

`GenCfg` — `path` (default `ts`) and `label` — plus the two names the dispatcher is keyed
on. One `validate.ts` is written there.

| Field         | Type      | Notes                                                                                     |
| ------------- | --------- | ----------------------------------------------------------------------------------------- |
| `commandNs`   | `string?` | The `GenModel` namespace that gets a `validate<Ns>(data)` dispatcher. Default `Command`.  |
| `commandBase` | `string?` | The `@discriminator`-carrying type inside it, excluded from the branches. Default `Base`. |

A model with no such namespace is the ordinary case: per-type validators are still
generated and nothing is reported. A namespace **without** the base, or a base without
`@discriminator`, is the half-configured shape — **MDL004** / **MDL005**. See
[the model contract](model-contract.md#4-the-command-convention).

**`ts` requires `schema` (CFG009).** The emitted validators read the schema at runtime,
so the schema target has to write it. The import specifier is computed from the two
resolved directories, which means they may sit anywhere relative to each other:

| `schema` resolves to | `ts` resolves to | emitted import            |
| -------------------- | ---------------- | ------------------------- |
| `gen/schema`         | `gen/ts`         | `"../schema/schema.json"` |
| `gen`                | `gen`            | `"./schema.json"`         |
| `gen/ts/schema`      | `gen/ts`         | `"./schema/schema.json"`  |

---

## Writing

Files are written **only when their content changes**, so a re-run that produces
identical output touches nothing and `verbose` reports `NO CHANGES`.

Each target is written as it completes, so a failure part-way through leaves the
earlier targets' files on disk. Under `strict`, input problems are reported before any
writing starts.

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

Two deliberate exceptions:

- the **Go implementation stubs** carry the banner _and_ a note beneath it. They are the
  one target you are invited to fill in, but `write()` still rewrites them whenever the
  api changes, so both halves have to be said: implement the api package in a file of
  your own and keep `impl/gen.go` as the list of what is still missing.
- **`java.additionalClasses`** content is passed through byte-identically, in both its
  verbatim and its generator form. genffi decides where that file lands, not what it
  says, so it does not sign it. Emit your own banner if you want one.
