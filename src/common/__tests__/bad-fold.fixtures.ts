/**
 * The three fold-graph rules, each in its own shape, in one file:
 *
 *   FOLD001  `Shared` is produced by two different parents.
 *   FOLD003  `Early` is declared above the interface that produces it.
 *   FOLD004  the chain reaching `Collide` uses `path` twice.
 *
 * Kept apart from `bad-api.fixtures.ts` because these need a well-formed handle root
 * to hang off, and mixing them with the untagged/undeclared cases would make it hard
 * to tell which diagnostic came from where.
 */
namespace Ts2xApi {
  /**
   * FOLD003 — declared before `Root`, which produces it.
   * @fold
   */
  export interface Early {
    peek: () => string;
  }

  /** @singleton */
  export interface Factory {
    open: () => Root;
  }

  /** @handle */
  export interface Root {
    early: (basePath: string) => Early;
    left: (basePath: string) => Left;
    right: (basePath: string) => Right;
    collide: (path: string) => Collide;
  }

  /** @fold */
  export interface Left {
    shared: (name: string) => Shared;
  }

  /** @fold */
  export interface Right {
    /** FOLD001 — `Shared` already has `Left.shared` as its producer. */
    shared: (name: string) => Shared;
  }

  /** @fold */
  export interface Shared {
    read: () => string;
  }

  /** @fold */
  export interface Collide {
    /** FOLD004 — `path` is already a parameter of `Root.collide`, up the chain. */
    read: (path: string) => string;
  }
}
