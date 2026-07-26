/**
 * Runnable example: generates code from ./examples/model.ts into ./examples/gen.
 *
 * Run with:  npm run example
 */
import { generate } from "../build/index.js";

generate({
  source: "./examples/model.ts",
  verbose: true,
  strict: true,

  // JSON Schema (from GenModel)
  schema: {
    basePath: "./examples/gen/schema",
    label: "Example JSON Schema",
  },

  // TypeScript Ajv validators (from GenModel)
  ts: {
    basePath: "./examples/gen/ts",
    label: "Example TS validators",
  },

  // Java records + interfaces (from GenModel), and the FFM binding (from GenApi)
  java: {
    basePath: "./examples/gen/java",
    pkg: "com.example.model",
    classSuffixes: [],
    // Lands in com.example.model.api, and loads the library `go.cgo.lib` names.
    api: {},
  },

  // Go: model (from GenModel) + api/cgo/impl (from GenApi)
  go: {
    basePath: "./examples/gen/go",
    pkg: "example",
    module: "github.com/example/blobstore",
    filePrefixes: {},
    model: { pkg: "model" },
    api: { pkg: "api" },
    cgo: { pkg: "internal/clib", lib: "blobstore" },
    impl: { pkg: "impl" },
  },
});
