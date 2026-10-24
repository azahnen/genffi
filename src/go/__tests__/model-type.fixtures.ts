/**
 * Fixture for `GenModel` types named from `GenApi`, in every position that crosses the
 * boundary, so the mapping is pinned by a compiler rather than by a string comparison:
 *
 *   parameter · return value · `@throws` · `@optional` · async · a `@fold` producer
 *
 * A model type is *not* a `GenApi` custom type and does not cross like one. It has no C
 * declaration at all: it is marshaled to JSON and crosses as `char*` plus a `size_t`, the
 * same shape a `Uint8Array` takes, and the CGo wrapper decodes it through the
 * `Marshal<T>` / `Unmarshal<T>` pair `src/go/model.ts` emits into the model package.
 *
 * Both kinds of model type are here, because the Go side of them differs:
 *
 *   `Command.Base`     an `@interface` base, which becomes a Go *interface* — so its
 *                      decode is a discriminator switch, and its encode returns nil for a
 *                      nil value (which is what a failed `@throws` call leaves behind)
 *   `Config.Settings`  a plain type, which becomes a Go struct and decodes directly
 *
 * `Handler` is a `@singleton` and `Session` a `@handle` with a `@fold` under it, so the
 * chain-replay path sees a model parameter too — that decode is recorded with the chain
 * and replayed inside every export below it, which no other position exercises.
 */
export namespace GenApi {
  /** The return shapes an early bail-out has to produce a zero value of. */
  export enum Outcome {
    OK = "OK",
    FAILED = "FAILED",
  }

  export type Receipt = {
    at: bigint;
    outcome: Outcome;
  };

  /** @singleton */
  export interface Handler {
    /** Parameter and return, the plain shape. */
    execute: (command: GenModel.Command.Base) => GenModel.Command.Base;
    /** A concrete model type rather than a polymorphic base. */
    configure: (settings: GenModel.Config.Settings) => void;
    /** The decode failure has somewhere to go. @throws */
    apply: (command: GenModel.Command.Base) => GenModel.Config.Settings;
    /** An out-parameter in front of the payload. @optional */
    peek: () => GenModel.Config.Settings;
    /** Mixed with a basic type, and returning one. */
    describe: (command: GenModel.Command.Base, verbose: boolean) => string;
    /**
     * `@throws` returning an **enum**, so the early return on a failed decode has to
     * produce a `C.Outcome` — which has no zero literal, being neither a pointer nor a
     * composite. @throws
     */
    classify: (command: GenModel.Command.Base) => Outcome;
    /**
     * The same for a struct crossing by value, whose zero is `C.Receipt{}` and not `0`.
     * @throws
     */
    receipt: (command: GenModel.Command.Base) => Receipt;
    /** And for a scalar, which is `0` and neither of the above. @throws */
    weigh: (command: GenModel.Command.Base) => bigint;
    /** The factory, so the handle below is reachable. */
    open: (settings: GenModel.Config.Settings) => Session;
    /**
     * The closer, on the singleton rather than on `Session` itself — which is the shape
     * api-contract §4 shows, and the only one that compiles: a closer declared *on* the
     * handle interface takes `handle int64` from the closer rule and again from the
     * interface being a `@handle`, and the wrapper emits the parameter twice.
     */
    close: (session: Session) => void;
    /** Installs the listener, which is otherwise unreachable (CB003). */
    observe: (observer: Observer) => void;
  }

  /** @handle */
  export interface Session {
    /** Async, so the decode runs in `_Start` and the encode in `_Await`. @throws */
    submit: (command: GenModel.Command.Base) => Promise<GenModel.Command.Base>;
    /** Produces the fold, carrying a model parameter into the chain. */
    scope: (scopeSettings: GenModel.Config.Settings) => Scope;
  }

  /** @fold */
  export interface Scope {
    /** Its signature is the chain's parameters, then its own. */
    resolve: (name: string) => string;
  }

  /**
   * A model type as a callback argument, which the proxy encodes when it posts rather than
   * when the caller collects: by then the implementation may be writing to the record.
   * @listener
   */
  export interface Observer {
    onSettings: (settings: GenModel.Config.Settings) => void;
  }
}

export namespace GenModel {
  export namespace Command {
    /**
     * @interface
     * @discriminator kind
     */
    export type Base = {
      kind: string;
    };

    export type Open = {
      kind: "Open";
      src: string;
    };

    export type Close = {
      kind: "Close";
      id: number;
    };
  }

  export namespace Config {
    export type Settings = {
      host: string;
      port: number;
      tags: string[];
    };
  }
}
