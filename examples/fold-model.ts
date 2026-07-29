/**
 * genffi example — handles, multi-level folds, and an API-only definitions file.
 *
 * The other two examples each show one pattern: `model.ts` a typed service surface,
 * `command-model.ts` a single byte-in / byte-out command bus. This one shows the axes
 * that compose on top of either, and that the other two do not reach:
 *
 *   - `export namespace` rather than a bare `namespace` — both work, because the
 *     namespace is matched on its fully-qualified name
 *   - **no `GenModel` at all**: an API-only input, driving the Go targets and nothing
 *     else. That is what the real downstream consumer ships.
 *   - a `@handle` object reached through a `@singleton` factory, and freed through a
 *     structural closer
 *   - a **two-level** `@fold` chain, where parameters accumulate down the chain
 *   - `extends` between `GenApi` interfaces, and where it is and is not safe
 *   - `@optional` accessors, alongside `@throws`
 *
 * Run `npm run example:fold` to generate into ./examples/gen-fold, which — unlike the
 * other two output directories — is committed, so the docs can point at real code.
 *
 * It is also the one example in **single-file mode**: the config lives at the bottom of
 * this file rather than beside it, so `genffi examples/fold-model.ts` is the whole
 * setup. The other three keep a `*.config.ts` next to them, which is the form to reach
 * for when one definitions file feeds more than one output tree.
 *
 * Every rule this file is careful about is noted at the line that depends on it, and
 * stated normatively in docs/guide/api-contract.md.
 */
import type { Config } from "../build/index.js";

export namespace GenApi {
  export enum Encoding {
    RAW = "RAW",
    GZIP = "GZIP",
  }

  export type StoreCfg = {
    root: string;
    encoding: Encoding;
  };

  /**
   * The one globally reachable object. `InitLibrary()` creates it by calling
   * `clib.NewInit()` — the single obligation genffi places on the implementation side,
   * and the one file it does not own. `go.cgo.init` below scaffolds it once (see
   * `gen-fold/example/internal/clib/init.go`, which carries no `DO NOT EDIT` banner
   * because from the first run on it is the consumer's file).
   * @singleton
   */
  export interface Stores {
    open: (cfg: StoreCfg) => Store;

    /**
     * The closer. Recognized *structurally* — exactly one parameter whose type is a
     * `@handle` interface, returning `void` — not by being called `close`. It takes
     * the handle index across the boundary and frees the table slot.
     */
    close: (store: Store) => void;
  }

  /**
   * Stateful, so it crosses the boundary as an `int64` index into a generated handle
   * table rather than by value. The two methods below are fold producers; neither is
   * exported to C itself.
   * @handle
   */
  export interface Store {
    blobReader: (basePath: string) => BlobReader;
    blobWriter: (basePath: string) => BlobWriter;
  }

  /**
   * A `@fold` gets no handle of its own: its methods are exported directly, and each
   * one replays the whole navigation chain from the root handle. Cheap to reach, but
   * re-navigated on every call — the opposite trade-off to `@handle`.
   *
   * Declared *after* `Store`, which produces it — the order a reader expects, though it
   * is no longer load-bearing: the chain is recorded when the producing method is visited
   * and read back when this interface's own methods are emitted, and genffi orders that
   * walk itself (`foldOrder`) so the reverse order generates the same code.
   * @fold
   */
  export interface BlobReader {
    path: () => string;

    /** Produces the second fold level. */
    readOnlyBlob: (path: string) => ReadOnlyBlob;

    /** @throws */
    syncBlobsToFs: (target: string) => string;
  }

  /**
   * Deliberately *not* `extends BlobReader`, even though it reads like it should.
   *
   * `extends` flattens — the subinterface re-emits the parent's members under its own
   * name — so inheriting from a fold *producer* would give `ReadOnlyBlob` a second
   * producer, and only one navigation chain can be recorded per folded type. The other
   * path then does not exist at the C boundary at all. genffi rejects that under
   * `strict` as FOLD001; see `WritableBlob` below for `extends` where it is safe.
   * @fold
   */
  export interface BlobWriter {
    path: () => string;
    writableBlob: (path: string) => WritableBlob;
  }

  /**
   * The second fold level. Note the parameter names down the chain: `basePath` on
   * `Store.blobReader`, `path` here. They must differ — a folded method's signature is
   * the chain's parameters followed by its own, so a repeat would emit a Go function
   * with two parameters of the same name.
   * @fold
   */
  export interface ReadOnlyBlob {
    exists: () => boolean;

    /**
     * `@optional` adds a `cok *C.short` out-parameter; Go returns `(T, bool)`.
     * @optional
     */
    size: () => bigint;

    /** @optional */
    eTag: () => string;

    /**
     * Length-carrying and optional at once, so both out-parameters appear, `clen`
     * before `cok`.
     * @optional
     */
    get: () => Uint8Array;
  }

  /**
   * `extends` where it is safe: `ReadOnlyBlob` produces no folds, so inheriting from it
   * duplicates no navigation chain. It still flattens — `WritableBlob` re-exports
   * `exists`, `size`, `eTag` and `get` under its own name, so `WritableBlob_Exists` and
   * `ReadOnlyBlob_Exists` are two separate C exports for one implementation.
   * @fold
   */
  export interface WritableBlob extends ReadOnlyBlob {
    /** @throws */
    put: (content: Uint8Array) => void;
  }
}

/**
 * Single-file mode: `source` is omitted, so it defaults to this file. Only the Go
 * targets are configured, and that is the point of the example rather than an oversight
 * — there is no `GenModel` here, so the schema, Java, TS-validator and Go-model
 * generators would all emit nothing. See docs/guide/use-cases.md ("API-only").
 *
 * `go.path` is `.` because this example's committed tree puts the Go packages directly
 * under `gen-fold/` rather than under the `gen-fold/go/` a target's default path would
 * give it.
 */
export default {
  outDir: "./gen-fold",
  verbose: true,

  go: {
    path: ".",
    pkgPrefix: "example",
    module: "github.com/example/blobstore",
    // `mod` and `cgo.init` are the two scaffolds: `go.mod` makes the committed tree an
    // actual Go module — `cd examples/gen-fold && go build ./...` builds it as it stands —
    // and `init` writes the factory `InitLibrary` calls, wired to the `impl` stubs below.
    // Both are written once, so re-running this example never touches either again; they
    // are the only committed files here that genffi does not rewrite.
    mod: {},
    api: {},
    cgo: { init: true },
    impl: {},
  },
} satisfies Config;
