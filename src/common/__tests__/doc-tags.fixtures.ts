/**
 * Fixture for the JSDoc tags that drive the whole FFI shape. Before this file the
 * tag paths had no coverage at all: every snapshot test is built over the hand-made
 * `ApiType` fixtures in `src/__tests__/fixtures.ts`, which set `singleton` / `handle` /
 * `fold` / `throws` / `returnOptional` directly and so never exercise the extraction
 * that reads them off the AST.
 *
 * Deliberately not a valid API — `Untagged` and `Overtagged` are shapes the generators
 * cannot handle, and no method produces `Handled` or `Folded`, so neither is reachable.
 * They are here because the extraction must report what the source says; rejecting
 * these shapes is validation's job, not the walk's.
 */
namespace Ts2xApi {
  /** @singleton */
  export interface Tagged {
    plain: () => string;

    /** @throws */
    fallible: () => string;

    /** @optional */
    maybe: () => bigint;

    /**
     * @throws
     * @optional
     */
    both: () => string;
  }

  /** @handle */
  export interface Handled {
    read: () => string;
  }

  /** @fold */
  export interface Folded {
    peek: () => string;
  }

  /** Carries no lifecycle tag at all. */
  export interface Untagged {
    nothing: () => void;
  }

  /**
   * Carries all three at once. The extraction sets all three booleans; nothing
   * downstream picks a winner.
   * @singleton
   * @handle
   * @fold
   */
  export interface Overtagged {
    confused: () => void;
  }
}
