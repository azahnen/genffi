/**
 * genffi config for the **command handler** example — one byte-in / byte-out FFI
 * function over a JSON command union.
 *
 * Run with:  npm run example:command
 */
import type { Config } from "../build/index.js";

export default {
  source: "./command-model.ts",
  outDir: "./gen-command",
  verbose: true,

  schema: { label: "Command JSON Schema" },

  // Includes the `validateCommand` dispatcher, because the namespace is named `Command`
  // and its `Base` carries a `@discriminator` (MDL004 / MDL005).
  ts: { label: "Command TS validators" },

  java: { pkg: "com.example.command" },

  go: {
    pkgPrefix: "example",
    module: "github.com/example/commandbus",
    model: {},
    api: {},
    cgo: {},
    impl: {},
  },
} satisfies Config;
