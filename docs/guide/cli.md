# The CLI

```
genffi [config]
```

Generates from a config module. The config is the same object
[`generate()`](configuration.md) takes, so nothing about what genffi produces changes —
the CLI only saves you from writing the driver script that calls it.

```bash
genffi                      # ./genffi.config.ts
genffi defs.ts              # a definitions file that exports its own config
genffi --dry-run --verbose  # show what a run would change
```

## Options

| Flag              | Notes                                                                                                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `[config]`, `-c`  | Config module. Default: the first of the candidates below found in the working directory.                                                                                      |
| `-s`, `--source`  | The `.ts` file declaring `GenApi` / `GenModel`, overriding the config.                                                                                                         |
| `-o`, `--out-dir` | Root directory every target is written under, overriding the config.                                                                                                           |
| `-v`, `--verbose` | Print a per-file `CREATED` / `UPDATED` / `NO CHANGES` / `EXISTS, LEFT ALONE` / `DRIFTED, LEFT ALONE` (`WOULD CREATE` / `WOULD UPDATE` under a dry run) line under each target. |
| `--strict`        | On by default. `--no-strict` generates from a problematic input anyway.                                                                                                        |
| `-d`, `--dry-run` | Report what would change; write nothing.                                                                                                                                       |

Everything structural — targets, packages, hooks — lives in the config file. There are
no flags for it, because a flag for `java.hooks` could not carry a function.

`--source` and `--out-dir` are resolved against the **working directory**, since that is
where you typed them. Paths inside the config are resolved against the **config file's
own directory**, so a config generates the same tree wherever it is invoked from.

## Exit codes

| Code | Meaning                                                                                                              |
| ---- | -------------------------------------------------------------------------------------------------------------------- |
| `0`  | Generated. Also the code for `--no-strict` with diagnostics: opting out of strict is opting out of them being fatal. |
| `1`  | `strict` aborted on a problem with the input. The diagnostics are on stderr.                                         |
| `2`  | The config could not be found, read, or did not export a configuration.                                              |

A [drifted scaffold](configuration.md#drift) is named on **stderr** and still exits `0`: the
file is yours, genffi did what it promised by leaving it alone, and a build that opted into a
scaffold did not ask to be failed by one.

## Where the config lives

Two layouts, one mechanism. The CLI imports a module and reads its default export; a
named `config` export and a function returning the object both work too.

### Beside the definitions file

The default. `genffi.config.ts`, `genffi.config.mts`, `genffi.config.js` and
`genffi.config.mjs` are looked for in that order.

```ts
// genffi.config.ts
import type { Config } from "genffi";

export default {
  source: "./defs.ts",
  outDir: "./gen",
  schema: {},
  java: { pkg: "com.example.model" },
} satisfies Config;
```

Reach for this when one definitions file feeds more than one output tree, or when the
config is long enough to want its own file.

### Inside the definitions file

`source` defaults to the config module itself, so a definitions file that exports a
config is a complete setup on its own:

```ts
// defs.ts
import type { Config } from "genffi";

namespace GenApi {
  /* … */
}

export default {
  outDir: "./gen",
  go: { module: "github.com/example/blobstore", api: {} },
} satisfies Config;
```

```bash
genffi defs.ts
```

[`examples/fold-model.ts`](../../examples/fold-model.ts) is the worked version.

Adding an `export` turns the file from a global script into a module, which changes
nothing about what genffi extracts from it — the namespace is matched on its
fully-qualified name either way. The committed
[`examples/gen-fold/`](../../examples/gen-fold) output is the regression test for exactly
that.

## Why TypeScript and not JSON

`java.hooks` and `java.additionalClasses` are **functions**, and no data format can hold one —
[`examples/data.config.ts`](../../examples/data.config.ts) is built entirely on the part JSON
could not express. genffi transpiles the config with the `typescript` it already depends on, in
process, so a relative import inside your config resolves against the config's own directory,
the way it reads. ([Why not Node's own type stripping.](../design/decisions.md#the-config-is-typescript))

## Using `generate()` instead

The CLI is a convenience, not a replacement. `generate()` stays exported and is the
right call when the config has to be computed, when you want the returned `files` list,
or when generation is one step of a larger build script. See
[configuration](configuration.md#what-generate-returns).
