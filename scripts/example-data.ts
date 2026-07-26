/**
 * Runnable example: a data model and nothing else.
 * Generates from ./examples/data-model.ts into ./examples/gen-data.
 *
 * Run with:  npm run example:data
 *
 * No `go.api` / `go.cgo` / `go.impl` and no `java.api`, because `data-model.ts` declares
 * no `GenApi` — there is no boundary to bind. That is the point of this example rather
 * than an oversight; see docs/use-cases.md ("A6 — Model only").
 *
 * It is also the one driver that uses the three Java naming/extension knobs, which are
 * otherwise only exercised by the unit tests.
 */
import { generate } from "../build/index.js";

/** Collected by the hooks below, and read by the `additionalClasses` thunk after. */
const namespaces = [];
const emitted = [];

generate({
  source: "./examples/data-model.ts",
  verbose: true,
  strict: true,

  schema: {
    basePath: "./examples/gen-data/schema",
    label: "Data JSON Schema",
  },

  ts: {
    basePath: "./examples/gen-data/ts",
    label: "Data TS validators",
  },

  java: {
    basePath: "./examples/gen-data/java",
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
        codeOrGenerator: (name, pkg) => `package ${pkg};

/** Everything genffi generated from data-model.ts, collected by the hooks in the driver. */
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
    basePath: "./examples/gen-data/go",
    pkg: "example",
    module: "github.com/example/config",
    filePrefixes: {},
    model: { pkg: "model" },
  },
});
