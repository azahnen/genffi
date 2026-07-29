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
   * A listener whose methods each try to say something back. Three shapes, one diagnostic
   * apiece, because the fix differs for each and none of them is a typo.
   * @listener
   */
  export interface Answers {
    /** Non-void: there is no moment at which the value could travel back. */
    ask: (question: string) => string;

    /** @throws */
    fallible: (name: string) => void;

    /** @optional */
    maybe: () => bigint;
  }

  /**
   * Asked to be asynchronous, which every callback already is.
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

  /** A listener as a struct field, where the C struct carries every field by value. */
  export type Bundle = {
    frame: Frame;
    sink: Answers;
  };
}
