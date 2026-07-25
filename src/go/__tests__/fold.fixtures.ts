/**
 * Fixture for the multi-level `@fold` chain, which nothing covered before: the hand-made
 * `ApiType` fixtures in `src/__tests__/fixtures.ts` go one fold deep, and `examples/model.ts`
 * does too. Modelled on the downstream consumer's real definitions, which is where every
 * rule below was first observed.
 *
 * It deliberately packs in all four fold rules at once:
 *
 *   R1  producers are declared *before* the folds they return. `bridgeToLang` records a
 *       chain when it visits the producing method and reads it back when it emits the
 *       folded interface's own methods, so the reverse order emits a body referencing an
 *       unassigned `folded`.
 *   R2  parameter names are unique down each chain (`basePath`, then `path`). Folded
 *       methods concatenate the parent factory's parameters with their own, so a repeat
 *       would emit a Go function with two parameters of the same name.
 *   R3  `ReadOnlyBlob` is produced by `BlobReader.readOnlyBlob` and again by the copy
 *       `BlobWriter` inherits — two producers for one folded type. Only one chain can be
 *       recorded, and the first in declaration order wins.
 *   R4  `BlobWriter extends BlobReader` flattens: the subinterface re-emits the parent's
 *       members under its own name, which is *why* R3 fires here.
 */
export namespace Ts2xApi {
  export type StoreCfg = {
    root: string;
  };

  /** @singleton */
  export interface Stores {
    open: (cfg: StoreCfg) => Store;
    close: (store: Store) => void;
  }

  /** @handle */
  export interface Store {
    blobReader: (basePath: string) => BlobReader;
    blobWriter: (basePath: string) => BlobWriter;
  }

  /** @fold */
  export interface BlobReader {
    path: () => string;
    readOnlyBlob: (path: string) => ReadOnlyBlob;
    /** @throws */
    syncBlobsToFs: (path: string) => string;
  }

  /** @fold */
  export interface BlobWriter extends BlobReader {
    writableBlob: (path: string) => WritableBlob;
  }

  /** @fold */
  export interface ReadOnlyBlob {
    exists: () => boolean;
    /** @optional */
    size: () => bigint;
    /** @optional */
    get: () => Uint8Array;
  }

  /** @fold */
  export interface WritableBlob extends ReadOnlyBlob {
    /** @throws */
    put: (content: Uint8Array) => void;
  }
}
