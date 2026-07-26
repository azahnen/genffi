/**
 * genffi config for the **typed service** example — every target at once.
 *
 * Run with:  npm run example
 *
 * Paths are resolved against this file's directory, not the working directory, so this
 * config generates the same tree whether you run it from the repo root or from here.
 *
 * In your own project the type import is `from "genffi"`; in-repo it points at the
 * build output, which is the same declarations under a different name.
 */
import type { Config } from "../build/index.js";

export default {
  source: "./model.ts",
  outDir: "./gen",
  verbose: true,

  // Each target's directory defaults to its own key — `gen/schema`, `gen/ts`,
  // `gen/java`, `gen/go` — so only the labels are worth saying here.
  schema: { label: "Example JSON Schema" },
  ts: { label: "Example TS validators" },

  // Java records + interfaces from GenModel, and — because `api` is present — the FFM
  // binding from GenApi, which lands in `com.example.model.api`.
  java: { pkg: "com.example.model", api: {} },

  // Go: model from GenModel, api/cgo/impl from GenApi. Every sub-package name below is
  // the default (`model`, `api`, `internal/clib`, `impl`), and so is the library name
  // the CGo wrapper builds — `blobstore`, the last segment of `module`, which
  // `java.api` above picks up too so the two sides cannot drift apart.
  go: {
    pkgPrefix: "example",
    module: "github.com/example/blobstore",
    model: {},
    api: {},
    cgo: {},
    impl: {},
  },
} satisfies Config;
