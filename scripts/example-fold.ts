/**
 * Runnable example: generates code from ./examples/fold-model.ts into
 * ./examples/gen-fold.
 *
 * Run with:  npm run example:fold
 *
 * Only the Go targets are configured, and that is the point of this example rather
 * than an oversight: `fold-model.ts` declares no `Ts2xModel` namespace, so there is no
 * data model for the schema, Java, TS-validator or Go-model generators to emit. Adding
 * them here would produce empty output. See docs/use-cases.md ("API-only").
 *
 * Unlike ./examples/gen and ./examples/gen-command, the output of this one is
 * committed — the docs link into it by line, and a diff here is how an unintended
 * codegen change gets noticed.
 */
import { generate } from "../build/index.js";

generate({
  source: "./examples/fold-model.ts",
  verbose: true,
  strict: true,

  go: {
    basePath: "./examples/gen-fold",
    pkg: "example",
    module: "github.com/example/blobstore",
    filePrefixes: {},
    api: { pkg: "api" },
    cgo: { pkg: "internal/clib" },
    impl: { pkg: "impl" },
  },
});
