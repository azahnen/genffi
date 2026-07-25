/**
 * Runnable example: generates code from ./examples/model.ts into ./examples/gen.
 *
 * Run with:  npm run example
 */
import { generate } from "../build/index.js";

generate({
  source: "./examples/model.ts",
  verbose: true,

  // JSON Schema (from Ts2xModel)
  schema: {
    basePath: "./examples/gen/schema",
    label: "Example JSON Schema",
  },

  // TypeScript Ajv validators (from Ts2xModel)
  ts: {
    basePath: "./examples/gen/ts",
    label: "Example TS validators",
  },

  // Java records + interfaces (from Ts2xModel)
  java: {
    basePath: "./examples/gen/java",
    pkg: "com.example.model",
    classSuffixes: [],
  },

  // Go: model (from Ts2xModel) + api/cgo/impl (from Ts2xApi)
  go: {
    basePath: "./examples/gen/go",
    pkg: "example",
    module: "github.com/example/blobstore",
    filePrefixes: {},
    model: { pkg: "model" },
    api: { pkg: "api" },
    cgo: { pkg: "internal/clib" },
    impl: { pkg: "impl" },
  },
});

console.log("\nDone. See ./examples/gen");
