/**
 * Fixture for `@listener` — the one lifecycle tag that points the other way.
 *
 * A `@listener` interface is implemented by the *caller* and called by the library, so the
 * wrapper generates a proxy that satisfies it by posting to the callback queue, and the
 * impl stubs generate nothing for it at all. It is named as a parameter and crosses as the
 * `int64` listener id.
 *
 * The point of the shapes below is that a callback argument crosses **exactly as a return
 * value would**, under the mapping its own type already has — so every allocator and every
 * freer the accessor reaches has to be one that already exists. One argument of each kind
 * that behaves differently:
 *
 *   - scalars, which are values and own nothing
 *   - a `string`, which is a `C.CString` the caller frees
 *   - a `Uint8Array`, which is length-carrying and may hold a NUL
 *   - a struct **by value**, which the caller frees with the recursive `Free<Struct>`
 *   - an enum, which crosses as an ordinal
 *   - an array, which is one `malloc` plus one allocation per element
 *   - a method with **no** parameters, whose accessor exists only to release the slot
 *
 * The last four methods run the *answer* back the other way again, which inverts every
 * sentence above: an answer is an inbound argument, so it crosses under the mapping a
 * **parameter** has and stays the caller's memory. `@throws` is what marks them, and the four
 * are one per leg of `_Return` — error alone, a scalar, a length-carrying value, and
 * `@optional` beside the error.
 *
 * `go-build.test.ts` compiles it and drives the queue under `-race`; `ffm-build.test.ts` is
 * what actually runs a callback, and the only thing that completes a round trip.
 */
export namespace GenApi {
  export type int = number & { readonly __int: unique symbol };

  export enum Level {
    DEBUG = "DEBUG",
    WARN = "WARN",
  }

  export type Frame = {
    label: string;
    weight: int;
  };

  /**
   * Implemented by the caller. A method without `@throws` is fire-and-forget — the library
   * posts and carries on, so there is nothing to wait for and nowhere to put a failure. One
   * *with* it answers back, which parks the emitting goroutine until the caller replies.
   * Carrying a value without the tag is reported (CB001).
   * @listener
   */
  export interface Events {
    /** Scalars: the accessor writes them and the caller frees nothing. */
    onProgress: (done: bigint, ratio: number, step: int, last: boolean) => void;

    /** Length-carrying, so `payload_length` rides along and NUL bytes survive. */
    onBlob: (name: string, payload: Uint8Array) => void;

    /** A struct by value and an enum ordinal, both reached through the existing mappers. */
    onFrame: (frame: Frame, level: Level) => void;

    /** An array: one backing allocation plus one per element. */
    onLabels: (labels: string[]) => void;

    /** No parameters at all — the accessor exists only to release the slot. */
    onDone: () => void;

    /**
     * Two-way, carrying an error and no value: the library waits, and all it learns is
     * whether the caller objected. The one shape where `_Return` has nothing but its
     * error leg.
     * @throws
     */
    confirm: (subject: string) => void;

    /**
     * Two-way with a scalar answer. `@throws` is not decoration here — CB001 requires it of
     * anything carrying a value, because a round trip that never happened has no value to
     * report and the tag is where that goes.
     * @throws
     */
    quota: (bytes: bigint) => int;

    /**
     * A length-carrying answer, so `value_length` rides inbound beside it exactly as a
     * declared `Uint8Array` parameter's does — and NUL bytes survive for the same reason.
     * @throws
     */
    sign: (payload: Uint8Array) => Uint8Array;

    /**
     * `@optional` and `@throws` together, which is the shape that pins the two apart:
     * absence is an answer the caller chose, and failure is the round trip not producing
     * one at all.
     * @optional
     * @throws
     */
    lookup: (key: string) => string;
  }

  /**
   * Takes the listener alongside an ordinary parameter, which is what pins that a
   * `@listener` parameter crosses as `int64` while the ones around it are unaffected.
   * @singleton
   */
  export interface Runner {
    /**
     * `@scoped` asserts that the listener is not retained past the call, which is what lets
     * the Java binding also emit an overload taking `Events` itself — so a caller can pass
     * an implementation inline instead of registering it by hand.
     * @scoped
     */
    run: (label: string, events: Events) => void;

    /**
     * The same listener at a second entry point, and deliberately **not** `@scoped`: a
     * caller holds the registration for this one. Both spellings therefore appear in one
     * generated class, which is the shape that would break if the overloads were ambiguous.
     */
    replay: (events: Events) => bigint;

    /**
     * Async and `@scoped` at once, which is the case where the two halves of the tag pull
     * apart: the *call* is over when the method returns, but the *operation* is not, so the
     * registration has to live until the future completes rather than until `_Start` does.
     * @scoped
     */
    runSlowly: (label: string, events: Events) => Promise<bigint>;
  }
}
