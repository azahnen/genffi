/**
 * genffi config for the **callback** example — the Go core calling back into the caller.
 *
 * Run with:  npm run example:callback
 */
import type { Config } from "../build/index.js";

export default {
  source: "./callback-model.ts",
  outDir: "./gen-callback",
  verbose: true,

  // No `schema` or `ts`: this file declares no `GenModel`, so both would emit nothing.
  // `java.pkg` is likewise absent — `java.api` alone is a complete configuration for a
  // definitions file whose signatures name no model type. Its `pkg` then has to be given
  // outright, because the default is `<java.pkg>.api` and there is no model half to derive
  // it from (CFG012).
  java: { api: { pkg: "com.example.syncer.api" } },

  go: {
    pkgPrefix: "example",
    module: "github.com/example/syncer",
    api: {},
    // `mod` and `cgo.init` are the two scaffolds, written once and never rewritten. They
    // are here so the output builds as it stands — `cd gen-callback/go && go build ./...` —
    // which for a callback example is worth the two extra files: the proxy carries a
    // `var _ api.SyncEvents = …` pin, and only a compiler can say it holds.
    mod: {},
    cgo: { init: true },
    impl: {},
  },
} satisfies Config;
