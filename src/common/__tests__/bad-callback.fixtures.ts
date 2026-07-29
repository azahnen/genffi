/**
 * Every way a `@listener` can be written wrong, one shape per rule.
 *
 * The rules exist because a listener is not a value: it is a *registration*, allocated by
 * the caller and closed by the caller, and the only thing that crosses is its `int64` id —
 * inwards, as a parameter. Every shape below is a position or a signature where that is not
 * true and the emitters would go on to write plausible code for it anyway.
 *
 * `Runner` takes each listener that is meant to be reachable, so only `Orphan` trips CB004
 * and the other assertions are not buried under it.
 *
 * Deliberately **not** here: the tag spelled `@callback`. TypeScript parses that as a
 * `JSDocCallbackTag` and drops it from `getJsDocTags` entirely, so such an interface reads
 * back as untagged and is already reported as API005 — there is no separate shape to
 * assert, and a fixture claiming otherwise would pin a rule genffi does not have.
 */
export namespace GenApi {
  export type Frame = {
    label: string;
  };

  /**
   * A listener whose methods try to answer back without the `@throws` that makes the round
   * trip legal, and two that answer with something no answer can carry.
   *
   * `fallible` is the shape that is *fine* — `=> void` with `@throws`, a two-way callback
   * carrying an error and no value — and is here so that the accepted half of the rule is
   * pinned by the same fixture as the rejected half.
   * @listener
   */
  export interface Answers {
    /** A value with nowhere to report a failed round trip (CB001). */
    ask: (question: string) => string;

    /**
     * Absence is answering back too, so it needs `@throws` just the same — and both halves
     * are named, because this is two reasons rather than one (CB001).
     * @optional
     */
    maybe: () => bigint;

    /** Legal: the answer is an error, and there is no value to invent. @throws */
    fallible: (name: string) => void;

    /**
     * A `@handle` travels back inwards, which would be the caller picking an index into the
     * library's own table (CB006).
     * @throws
     */
    pick: () => Session;

    /**
     * A `@fold` is a navigation chain rather than a value, so nothing can carry it (CB006).
     * @throws
     */
    narrow: () => Viewer;
  }

  /**
   * Asked to be asynchronous. A callback that answers does so by blocking — the future
   * registry is for downcalls and has no id to hand a listener.
   * @listener
   */
  export interface Deferred {
    later: (label: string) => Promise<void>;
  }

  /**
   * A listener taking another listener, and one shadowing the generated accessor's own
   * parameter and local.
   * @listener
   */
  export interface Nested {
    onEach: (inv: string, args: string, inner: Answers) => void;
  }

  /**
   * Nothing takes this one, so nothing can ever install one.
   * @listener
   */
  export interface Orphan {
    onTick: () => void;
  }

  /**
   * The positions a listener may not appear in. `take` is the one that is fine, and is also
   * what keeps `Answers` from tripping CB004 alongside everything else.
   * @singleton
   */
  export interface Runner {
    produce: () => Answers;
    many: (all: Answers[]) => void;
    take: (one: Answers) => void;
    reachable: (a: Deferred, b: Nested) => void;

    /** Keeps `Session` reachable, so `Answers.pick` is the only thing reported about it. */
    open: () => Session;

    /**
     * `@scoped` with no listener to scope. The tag asserts something about a parameter that
     * is not there, so it generates nothing and silently means nothing (CB005).
     * @scoped
     */
    adrift: (label: string) => void;

    /**
     * A fold producer, which makes no native call at all — it captures its parameters into
     * a chain that every method below replays, so the listener is retained by construction
     * and there is no call to scope a registration to (CB005).
     * @scoped
     */
    view: (one: Answers) => Viewer;
  }

  /** @fold */
  export interface Viewer {
    peek: () => string;
  }

  /** @handle */
  export interface Session {
    label: () => string;
  }

  /** A listener as a struct field, where the C struct carries every field by value. */
  export type Bundle = {
    frame: Frame;
    sink: Answers;
  };
}
