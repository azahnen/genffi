/**
 * Fixture for `Promise<T>` — the spelling that makes a method asynchronous.
 *
 * Async is expressed in the source type rather than by a JSDoc tag, so that the
 * definitions file typechecks against an implementation that really is async. The
 * extractor unwraps the `Promise` into `returnType` plus `async: true`, which is what
 * lets `@throws` and `@optional` stay orthogonal: an async method still reports its
 * error through `cerr` and its presence through `cok`, only later.
 *
 * Every shape here exists to drive a different part of the emitted C ABI:
 *
 *   - `Promise<void>` — an `_Await` with no return value at all
 *   - `Promise<Uint8Array>` — the `clen` out-parameter, and the one shape that only
 *     works because `normalizeTypeName` runs first: since the TypeScript 5.7 libs it
 *     prints as `Promise<Uint8Array<ArrayBufferLike>>`, a *two*-level generic
 *   - `@optional` — `cok`, moved onto `_Await`
 *   - `@throws` — `cerr`, moved onto `_Await`
 *   - an async `@handle` factory — registration happens on the awaiting thread
 *   - an async method on a two-level `@fold` — the navigation chain is replayed inside
 *     the goroutine, while the root handle is resolved synchronously in `_Start`
 *
 * `Jobs.submit` is deliberately sync and returns a `@handle` alongside the async
 * `open`, so the generated wrapper has to keep both registration paths working.
 */
namespace GenApi {
  export type int = number & { readonly __int: unique symbol };

  export type StoreCfg = {
    root: string;
  };

  /** @singleton */
  export interface Stores {
    /** An async factory: the handle is registered when the future is awaited. */
    open: (cfg: StoreCfg) => Promise<Store>;

    /** A sync factory beside it, so both registration paths stay exercised. */
    adopt: (root: string) => Store;

    close: (store: Store) => void;
  }

  /** @handle */
  export interface Store {
    /** Sync, on an interface that also has async methods. */
    root: () => string;

    /** The plain async case: one scalar in, one scalar out. */
    resolve: (path: string) => Promise<string>;

    /** Async with nothing to return — `_Await` has no return value. */
    flush: () => Promise<void>;

    /** Async returning a width-contracted integer. */
    count: () => Promise<int>;

    /** Async returning a struct by value. */
    config: () => Promise<StoreCfg>;

    blobReader: (basePath: string) => BlobReader;
  }

  /** @fold */
  export interface BlobReader {
    path: () => string;

    /** Async on a fold: the chain is replayed inside the goroutine. */
    list: () => Promise<string[]>;

    /**
     * `Promise<Uint8Array>` prints as `Promise<Uint8Array<ArrayBufferLike>>`, so this
     * only unwraps because `normalizeTypeName` strips the inner argument list first.
     * @throws
     */
    get: (name: string) => Promise<Uint8Array>;

    /** @optional */
    etag: (name: string) => Promise<string>;

    blob: (name: string) => ReadOnlyBlob;
  }

  /** @fold */
  export interface ReadOnlyBlob {
    /** Async two levels down the fold chain. */
    size: () => Promise<bigint>;

    /**
     * Async with both out-parameters, which pins their order on `_Await`.
     * @optional
     * @throws
     */
    checksum: () => Promise<string>;
  }
}
