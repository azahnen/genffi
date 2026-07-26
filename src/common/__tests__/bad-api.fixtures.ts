/**
 * A definitions file that breaks as many `Ts2xApi` rules as can coexist in one file,
 * so `validate.test.ts` can assert the whole set of codes at once.
 *
 * Every interface here is named after what is wrong with it. It is not meant to be
 * generatable — several of these shapes produce Go that does not compile, which is
 * precisely why they are errors.
 */
namespace Ts2xApi {
  export type Cfg = {
    /** API004 — `Missing` is declared nowhere. */
    ref: Missing;
  };

  /** API005 — no lifecycle tag at all. */
  export interface Untagged {
    read: () => string;
  }

  /**
   * API006 — two lifecycle tags.
   * @singleton
   * @handle
   */
  export interface Overtagged {
    read: () => string;
  }

  /** @singleton */
  export interface Broken {
    /** API002 — a function-typed parameter the signature parser cannot read. */
    callback: (onDone: (value: string) => void) => void;

    /** API007 — not a function, so it is dropped outright. */
    label: string;

    /** API003 — a generic type. */
    boxed: (box: Map<string, string>) => void;

    /** API004 — an undeclared capitalized type. */
    unknown: (cfg: Nowhere) => void;

    /** API008 — `void` in parameter position. */
    voided: (nothing: void) => void;

    /** API009 — a parameter named after a generated local. */
    shadowed: (handle: string) => void;

    /**
     * API011 — an array whose elements each need their own length. Arrays of every
     * other type work; this one has nowhere to put the per-element extent.
     */
    chunks: (parts: Uint8Array[]) => void;
  }

  /**
   * HDL001 — a handle nothing ever returns, so none of its exports is reachable.
   * @handle
   */
  export interface Orphan {
    read: () => string;
  }

  /**
   * FOLD002 — a fold nothing ever returns, so its exports would reference an
   * unassigned `folded`.
   * @fold
   */
  export interface Unreachable {
    peek: () => string;
  }
}

type Missing = { a: string };
type Nowhere = { b: string };
