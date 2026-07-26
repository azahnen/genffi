/**
 * The fold-graph rules, each in its own shape, in one file:
 *
 *   FOLD001  `Shared` is produced by two different parents.
 *   FOLD004  the chain reaching `Collide` uses `path` twice.
 *   FOLD004  the chain reaching `Shadow` uses `root`, the name the generated Java class
 *            gives the `Root` handle it holds — reported only when `java.api` is
 *            configured, since only that target has such a field (#66).
 *
 * `Early` is declared above its producer, which used to be FOLD003 and is now legal —
 * `foldOrder` orders the walk rather than the source (#50). Kept in place as the shape
 * that proves the retired rule stays retired.
 *
 * Kept apart from `bad-api.fixtures.ts` because these need a well-formed handle root
 * to hang off, and mixing them with the untagged/undeclared cases would make it hard
 * to tell which diagnostic came from where.
 */
namespace GenApi {
  /**
   * Declared before `Root`, which produces it — legal since #50.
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
    shadow: (root: string) => Shadow;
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

  /**
   * FOLD004 under `java.api` — the chain parameter is called `root`, and so is the field
   * the generated `Shadow` class holds its `Root` handle in. Legal for a Go-only build.
   * @fold
   */
  export interface Shadow {
    read: () => string;
  }
}
