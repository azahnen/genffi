/**
 * genffi example — `@listener`, the boundary run the other way.
 *
 * Every other example is a downcall: the caller asks, the Go core answers. This one is the
 * axis none of them reach — the core calling **back into** the caller, for progress, events
 * and log lines. It is the only example with a `@listener` interface, and the only place to
 * look for what one generates.
 *
 * What it deliberately leaves out, because another example owns it: structs and enums as a
 * *service* surface (`model.ts`), the JSON command bus (`command-model.ts`), `@handle` and
 * `@fold` navigation (`fold-model.ts`), and the model-only shape (`data-model.ts`). The
 * `@handle` here is one line deep and exists only to hang a second listener-taking method
 * off something that is not the singleton.
 *
 * Run `npm run example:callback` to generate into ./examples/gen-callback.
 *
 * The rules every line of this depends on are normative in docs/guide/callbacks.md.
 */
export namespace GenApi {
  export type int = number & { readonly __int: unique symbol };

  export enum Severity {
    INFO = "INFO",
    WARN = "WARN",
    ERROR = "ERROR",
  }

  export type Entry = {
    file: string;
    bytes: bigint;
  };

  /**
   * The interface **you** implement. Everything about its shape follows from the direction:
   * no handle table, no singleton variable, no C export of its own — it crosses as the
   * `int64` id of a registration the caller allocated, and the wrapper generates a proxy
   * that satisfies the Go interface by posting to a queue.
   *
   * The tag is `@listener` and not `@callback`: TypeScript parses the latter as a JSDoc type
   * declaration and drops it, so an interface wearing it would read back as untagged
   * (API005). See docs/guide/callbacks.md §1.
   *
   * A method returning `void` is **fire-and-forget**: the library posts and carries on, so
   * nothing you do in it can be observed and taking a long time is back-pressure rather than a
   * block. `@throws` makes one **two-way** instead — the library waits for it, so it can carry
   * an answer and a failure. Carrying a value without the tag is reported (CB001), because a
   * round trip that never happened has no value to report and nowhere to say so.
   * @listener
   */
  export interface SyncEvents {
    /** Scalars, which are values and own nothing on either side. */
    onProgress: (done: int, total: int) => void;

    /**
     * A struct crosses by value and an enum as its ordinal — the same mapping each would
     * get as a *return* value, which is the whole of how a callback argument crosses.
     */
    onEntry: (entry: Entry, severity: Severity) => void;

    /**
     * Length-carrying, so a `payload_length` rides along and a NUL in the middle survives.
     * The caller frees the payload with `FreeBytes`, exactly as it would a returned one.
     */
    onBlob: (name: string, payload: Uint8Array) => void;

    /** No parameters. Its accessor exists so that the invocation slot still goes back. */
    onFinished: () => void;

    /**
     * **Two-way**, which is what `@throws` buys: the library asks, and waits. The goroutine
     * that called is parked until you return, so this one is a question rather than a
     * notification — the sync asks whether it may overwrite a file, and does what you say.
     *
     * The answer travels *inwards*, which inverts the ownership rule above: it is your memory,
     * borrowed for the duration of the call, exactly as a downcall argument is. Anything you
     * throw reaches the Go implementation as its `error`.
     *
     * You may call back into the library from here — the binding runs two-way callbacks on a
     * pool of their own so that the thread delivering answers is never the thread waiting for
     * one. See docs/guide/callbacks.md §2 and §6.
     * @throws
     */
    mayReplace: (file: string) => boolean;

    /**
     * `@optional` alongside `@throws`, so absence and failure stay distinguishable: an empty
     * `Optional` is a rename you declined to supply, and an exception is the question not
     * getting answered at all.
     * @optional
     * @throws
     */
    renameTo: (file: string) => string;
  }

  /**
   * @singleton
   */
  export interface Syncs {
    /**
     * The listener is an ordinary parameter — the one position it may appear in (CB003).
     * The Go implementation receives `api.SyncEvents` and calls it like any other interface.
     *
     * `@scoped` is the author asserting the one thing genffi cannot infer: that this method
     * does not keep the listener once it returns. Given that, the Java binding emits a
     * *second* overload taking `SyncEvents` itself and manages the registration around the
     * call — so the call site is `Syncs.run("/data", myEvents)` rather than a token held by
     * hand. Both overloads exist, so a caller who does need the token still has it.
     * @scoped
     */
    run: (target: string, events: SyncEvents) => void;

    open: (root: string) => Session;
    close: (session: Session) => void;
  }

  /**
   * A handle, so that the example also shows a listener installed on something other than
   * the singleton — the id crosses the same way wherever it is taken.
   * @handle
   */
  export interface Session {
    /**
     * Deliberately **not** `@scoped`: a watch outlives the call that installs it, which is
     * exactly the case the tag would be wrong for. The caller holds the registration and
     * closes it when it has finished watching.
     */
    watch: (events: SyncEvents) => void;

    entries: () => Entry[];
  }
}
