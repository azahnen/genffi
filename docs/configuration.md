# Configuration

The full reference for the object passed to `generate()`. The
[README's table](../README.md#config-reference) is the short version.

```ts
import { generate } from "genffi";

const { diagnostics } = generate({
  source: "./defs.ts",
  strict: true,
  verbose: true,
  schema: { basePath: "./gen/schema" },
  ts: { basePath: "./gen/ts" },
  java: { basePath: "./gen/java", pkg: "com.example.model" },
  go: {
    basePath: "./gen/go",
    pkg: "example",
    module: "github.com/example/blobstore",
    filePrefixes: {},
    model: { pkg: "model" },
    api: { pkg: "api" },
    cgo: { pkg: "internal/clib" },
    impl: { pkg: "impl" },
  },
});
```

---

## Top level

| Field     | Type       | Notes                                                                                                                                                                                                                                                        |
| --------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `source`  | `string`   | **Required.** Path to the one `.ts` file declaring `GenApi` / `GenModel`. Resolved against `process.cwd()`, so it depends on where the driver is run from, not where it lives. A single file — imports are not followed for the model pass. **(CFG001–003)** |
| `strict`  | `boolean?` | Abort on the first stage that finds a problem. Default `false`. See [validation](validation.md).                                                                                                                                                             |
| `verbose` | `boolean?` | Print a per-file `UPDATED` / `NO CHANGES` line under each target's label.                                                                                                                                                                                    |
| `schema`  | `GenCfg?`  | JSON Schema.                                                                                                                                                                                                                                                 |
| `ts`      | `GenCfg?`  | Ajv validators.                                                                                                                                                                                                                                              |
| `java`    | `JavaCfg?` | Records, interfaces, `Identifiers` — and, with `java.api`, the FFM binding.                                                                                                                                                                                  |
| `go`      | `GoCfg?`   | See below.                                                                                                                                                                                                                                                   |

`generate()` returns `{ diagnostics }`. Every target is `GenCfg = { basePath, label? }`
at minimum; `label` is a display name used in the `verbose` output and nothing else.

### Generators are selected by key _presence_

`api: { pkg: "api" }` enables the Go API target; `api: {}` also enables it, with the
default package name. Omitting the key — or commenting it out — disables it. There are
no boolean switches, and an empty object is not "off".

**At least one target must be configured (CFG004)**, and each configured target needs a
`basePath` **(CFG005)**.

---

## `go`

| Field          | Type                     | Notes                                                                                                                            |
| -------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `basePath`     | `string`                 | **Required.** Root for every Go file.                                                                                            |
| `module`       | `string`                 | **Required.** Your Go module path; interpolated into the generated imports. **(CFG007)**                                         |
| `pkg`          | `string`                 | Prefix prepended to each sub-target's package. **`""` is valid and means "no prefix"** — generate straight into the module root. |
| `filePrefixes` | `Record<string, string>` | Namespace → filename prefix, e.g. `{ Command: "cmd-" }`. **Only affects the `model` target**; harmless but inert without it.     |
| `label`        | `string?`                | Display name for `verbose`.                                                                                                      |
| `model`        | `GoPkgCfg?`              | Structs, constructors, consts, enums. From `GenModel`. Default pkg `model`.                                                      |
| `api`          | `GoPkgCfg?`              | Go interface definitions. From `GenApi`. Default pkg `api`.                                                                      |
| `cgo`          | `GoCgoCfg?`              | The `//export`ed C-ABI wrapper, plus the `Makefile` that links it. Default pkg `internal/clib`.                                  |
| `impl`         | `GoPkgCfg?`              | Implementation stubs that `panic("not implemented yet")`. Default pkg `impl`.                                                    |

### `cgo` and `impl` require `api` **(CFG008)**

Both are only read inside the `api` branch, because both import the generated API
package. Configure either without `api` and **nothing is emitted for either** — no
error, no files.

`model` is independent of all three.

### `cgo.lib` — the shared library's name

`GoCgoCfg` is `GoPkgCfg` plus one field:

| Field | Type      | Notes                                                                                                                                                         |
| ----- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lib` | `string?` | Library name without the platform's `lib` prefix or extension. Defaults to the last segment of `module`, so `github.com/example/blobstore` gives `blobstore`. |

It is what the emitted `<cgo.pkg>/main/Makefile` builds and what a foreign caller passes
to `System.loadLibrary` or `dlopen` — and [`java.api`](#java) picks it up by default, so
the two sides cannot drift apart. See [the Java binding](java-binding.md#building-the-library).

### Path composition

```
<basePath>/<pkg>/<subPkg with dots → slashes>/<filename>.go
```

- `pkg` and the sub-target `pkg` are joined with `/`; `pkg: ""` drops the segment.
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
| `basePath`          | `string`           | **Required.**                                                                             |
| `pkg`               | `string`           | **Required.** Java package for the emitted types. **(CFG006)**                            |
| `classSuffixes`     | `string[]?`        | Namespaces whose name is appended to each class, so `Command.Open` becomes `OpenCommand`. |
| `additionalClasses` | `ClassGenerators?` | Extra generators appended to the output.                                                  |
| `hooks`             | `Hooks?`           | `onNamespace` / `onClass` for project-specific extension.                                 |
| `api`               | `JavaApiCfg?`      | The `GenApi`-driven FFM binding. From `GenApi`, unlike everything above it.               |

Output goes to `<basePath>/<pkg as directories>/<Type>.java`.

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

`GenCfg` only — `basePath` and `label`. One `validate.ts` is written to `basePath`.

**`ts` requires `schema` (CFG009).** The emitted validators read the schema at runtime,
so the schema target has to write it. The import specifier is computed from the two
`basePath`s, which means the directories may sit anywhere relative to each other:

| `schema.basePath` | `ts.basePath` | emitted import            |
| ----------------- | ------------- | ------------------------- |
| `gen/schema`      | `gen/ts`      | `"../schema/schema.json"` |
| `gen`             | `gen`         | `"./schema.json"`         |
| `gen/ts/schema`   | `gen/ts`      | `"./schema/schema.json"`  |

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

---

## Known config warts

- **`GoApiCfg` is exported from the package but referenced nowhere.** `GoCfg.api` is a
  plain `GoPkgCfg`; the `cgo` / `cgoPkg` fields on `GoApiCfg` are vestigial. Do not
  treat it as part of the API.
- `go.filePrefixes` is required by the type but inert unless `go.model` is set.
