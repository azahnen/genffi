/**
 * The shapes a `GenModel` reference from `GenApi` is refused in, each in its own member:
 *
 *   API013  `Deep` is nested two namespaces down, so it has no schema definition to
 *           marshal against — the model pass's depth rule (MDL002) seen from this side.
 *   API013  `Loose` is declared directly under `GenModel`, one namespace too shallow.
 *   API013  `Opaque` is an `@interface` base with no `@discriminator`, so it becomes a Go
 *           interface that nothing can decode into.
 *   API014  an array of a model type — one JSON payload crosses per value.
 *   API015  a model type as a field of a `GenApi` `export type`, whose fields all cross
 *           by value in a C struct.
 *   API016  `Abstract` is extended by another model type, which makes it a Java interface
 *           with nothing to instantiate on decode.
 *
 * `Good` is the shape that must stay clean, so a rule that fires on everything is visible
 * as a rule that fires on everything.
 */
namespace GenApi {
  /** Its one legal field, so a struct with no properties is not what makes it pass. */
  export type Envelope = {
    label: string;
    /** API015 */
    payload: GenModel.Command.Good;
  };

  /** @singleton */
  export interface Handler {
    ok: (command: GenModel.Command.Good) => void;
    /** API013 — too deep */
    deep: (command: GenModel.Command.Nested.Deep) => void;
    /** API013 — too shallow */
    loose: (command: GenModel.Loose) => void;
    /** API013 — an interface base with nothing to dispatch on */
    opaque: (command: GenModel.Opaques.Opaque) => void;
    /** API016 — a base, and therefore abstract */
    abstract: (store: GenModel.Stores.Abstract) => void;
    /** The subtype of the same base, which is the shape that must stay clean. */
    concrete: (store: GenModel.Stores.Concrete) => void;
    /** API014 */
    many: (commands: GenModel.Command.Good[]) => void;
    take: (envelope: Envelope) => void;
  }
}

namespace GenModel {
  /** One namespace too shallow: `GenModel.<Type>` rather than `GenModel.<Ns>.<Type>`. */
  export type Loose = {
    id: number;
  };

  export namespace Command {
    /**
     * @interface
     * @discriminator kind
     */
    export type Base = {
      kind: string;
    };

    export type Good = {
      kind: "Good";
      src: string;
    };

    export namespace Nested {
      /** One namespace too deep, so the model pass emits no struct for it. */
      export type Deep = {
        kind: "Deep";
      };
    }
  }

  export namespace Stores {
    /** Extended below, which is what makes it abstract — a Java interface. */
    export type Abstract = {
      src: string;
    };

    export type Concrete = Abstract & {
      path: string;
    };
  }

  export namespace Opaques {
    /**
     * An `@interface` base with no `@discriminator`: a Go interface with no way to find
     * the concrete type a payload names.
     * @interface
     */
    export type Opaque = {
      tag: string;
    };

    export type One = {
      tag: "One";
    };
  }
}
