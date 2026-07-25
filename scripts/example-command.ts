/**
 * Runnable example: the "command handler" pattern.
 * Generates from ./examples/command-model.ts into ./examples/gen-command.
 *
 * Run with:  npm run example:command
 */
import { generate } from "../build/index.js";

generate({
  source: "./examples/command-model.ts",
  verbose: true,

  // JSON Schema for the command union
  schema: {
    basePath: "./examples/gen-command/schema",
    label: "Command JSON Schema",
  },

  // TS validators — includes the `validateCommand` dispatcher (namespace is "Command")
  ts: {
    basePath: "./examples/gen-command/ts",
    label: "Command TS validators",
  },

  // Java command DTOs (records + polymorphic interface)
  java: {
    basePath: "./examples/gen-command/java",
    pkg: "com.example.command",
    classSuffixes: [],
  },

  // Go: command DTOs (model) + the single execute() FFI function (api/cgo/impl)
  go: {
    basePath: "./examples/gen-command/go",
    pkg: "example",
    module: "github.com/example/commandbus",
    filePrefixes: {},
    model: { pkg: "model" },
    api: { pkg: "api" },
    cgo: { pkg: "internal/clib" },
    impl: { pkg: "impl" },
  },
});

console.log("\nDone. See ./examples/gen-command");
