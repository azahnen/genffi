/**
 * Fixture for every way `Promise` can be written that genffi refuses — the `ASY` family.
 *
 * The point of each is that the failure is otherwise *quiet*. A `Promise` genffi cannot
 * read reaches `typeToLang`, which assumes any capitalized unknown is a declared struct,
 * and emits `C.Promise<string>` into the C header — a type nothing declares. And a
 * promise in a position where asynchrony has no meaning is worse than unsupported: it
 * reads as though it were honored.
 *
 * Not a type-checkable file: `Store.gone` is deliberately declared with a nested promise
 * and `Meta.pending` with a promise in a data field, neither of which any implementation
 * could satisfy. It is fed to `generateApi` for its diagnostics, never compiled.
 */
namespace GenApi {
  /** A data type has no behavior, so it has nowhere to be asynchronous — ASY005. */
  export type Meta = {
    label: string;
    pending: Promise<string>;
  };

  /** @singleton */
  export interface Stores {
    /** A parameter's value has to exist by the time the call is made — ASY001. */
    open: (cfg: Promise<Meta>) => Store;

    /** A closer cannot defer releasing the slot — ASY004. */
    close: (store: Store) => Promise<void>;
  }

  /** @handle */
  export interface Store {
    /** One level is all `unwrapPromise` takes off, so this stays malformed — ASY002. */
    gone: () => Promise<Promise<string>>;

    /** A fold producer has no export to await — ASY003. */
    reader: () => Promise<BlobReader>;

    /**
     * Async, so it claims two symbols — `Store_Resolve_Start` and `Store_Resolve_Await`
     * — rather than one. The method below capitalizes to `Store_Resolve_Await` too, so
     * the two collide in the flat C namespace. Note it takes an underscored name to do
     * it: `resolveAwait` would be `Store_ResolveAwait`, which is a different symbol.
     * Unlikely to be written by hand, but the pair has to be registered for the check to
     * be capable of seeing it at all.
     */
    resolve: (path: string) => Promise<string>;
    resolve_Await: (path: string) => string;

    /** `future` is the `_Await` parameter, `recv` and `fut` are closure params — API009. */
    reserved: (future: string, recv: string, fut: string) => string;
  }

  /** @fold */
  export interface BlobReader {
    path: () => string;
  }
}
