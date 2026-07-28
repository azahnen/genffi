import { scaffolded } from "../common/generated.ts";
import type { Result } from "../common/io.ts";

/**
 * The `go` directive of a scaffolded `go.mod`. Not a guess: it is the version
 * `go-build.test.ts` and `ffm-build.test.ts` compile every fixture under, so it is the one
 * the emitted Go is actually known to build with. `go.mod.version` overrides it, and the
 * consumer owns the file from the first run anyway.
 */
export const GO_VERSION = "1.24";

const NOTE = `The module the generated packages live in, so that a fresh output tree is a
Go module and not a directory the toolchain refuses to look at.

Nothing is required beyond the two directives below — the emitted code imports
this module and the standard library, and nothing else. Add your own \`require\`s
and \`go mod tidy\` freely: written only when it is absent, so every later run
leaves it alone.

The fingerprint below is how a later run tells that the definitions have moved
on from what is here — renaming \`go.module\` in your config, above all, which
changes every generated import and would otherwise leave this file quietly
declaring the old path.`;

/**
 * `go.mod` at the module root — which is the Go target's own output directory, since that is
 * what `go.module` names: an import is `<module>/<pkgPrefix><pkg>`, so the package tree hangs
 * directly off it.
 *
 * A **scaffold**, for the same reason as the other two: genffi knows the module path and the
 * language version, and knows nothing about the dependencies the consumer will add. Writing
 * it on every run would undo a `go mod tidy` each time.
 */
export const generateGoMod = (
  name: string,
  module: string,
  version: string = GO_VERSION,
): Result => ({
  name,
  files: [
    {
      path: "go.mod",
      // `//` comments are part of the go.mod grammar, and the toolchain keeps them across a
      // `go mod tidy` — which `go-build.test.ts` relies on by compiling this very file.
      content: scaffolded(`module ${module}\n\ngo ${version}\n`, "//", NOTE),
      once: true,
    },
  ],
});
