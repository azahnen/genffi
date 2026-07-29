/**
 * genffi config for the **model only** example — a data model with no FFI boundary.
 *
 * Run with:  npm run example:data
 *
 * No `go.api` / `go.cgo` / `go.impl` and no `java.api`, because `data-model.ts` declares
 * no `GenApi`. That is the point of this example rather than an oversight; see
 * docs/guide/use-cases.md ("A6 — Model only").
 *
 * It is also the config that shows why a genffi config is a TypeScript module and not a
 * JSON file: `hooks` and `additionalClasses` below are *functions*, and no data format
 * can hold them.
 */
import type { Config } from "../build/index.js";

/** Collected by the hooks below, and read by the `additionalClasses` thunk after. */
const namespaces: string[] = [];
const emitted: string[] = [];

export default {
  source: "./data-model.ts",
  outDir: "./gen-data",
  verbose: true,

  schema: { label: "Data JSON Schema" },
  ts: { label: "Data TS validators" },

  java: {
    pkg: "com.example.data",

    // `Config.Store` becomes `StoreConfig`, and the suffix follows the type through
    // every reference to it — `DaemonConfig.primary` is a `StoreConfig` too.
    classSuffixes: ["Config"],

    // Called as the generator walks the model, before anything is written. The reserved
    // namespaces short-circuit earlier, so neither hook sees `Consts` or `Enums`.
    hooks: {
      onNamespace: (ns) => {
        namespaces.push(ns);
      },
      onClass: (ns, name) => {
        emitted.push(`${ns}.${name}`);
      },
    },

    // A thunk rather than an array, because it reports what the hooks collected — which
    // is only complete once the model classes have been emitted. That ordering is the
    // whole reason the thunk form exists.
    additionalClasses: () => [
      {
        name: "ModelIndex",
        pkg: "com.example.data",
        codeOrGenerator: (name: string, pkg: string) => `package ${pkg};

/** Everything genffi generated from data-model.ts, collected by the hooks in the config. */
public interface ${name} {
  java.util.List<String> NAMESPACES = java.util.List.of(
${namespaces.map((ns) => `      "${ns}"`).join(",\n")});

  java.util.List<String> TYPES = java.util.List.of(
${emitted.map((type) => `      "${type}"`).join(",\n")});
}
`,
      },
    ],
  },

  go: {
    pkgPrefix: "example",
    module: "github.com/example/config",
    model: {},
  },
} satisfies Config;
