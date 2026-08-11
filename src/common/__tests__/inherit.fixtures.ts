/**
 * Fixture for inheritance in `GenModel` — `interface B extends A` and the `A & {…}` that
 * spells the same thing — in the four shapes the emitters render differently:
 *
 *   `Store`    a base extended from its own namespace, carrying a `@default` and an
 *              `@optional` so the inherited half of a constructor is exercised too
 *   `Remote`   the `type` spelling, and a base in *another* namespace
 *   `Command`  inheritance next to the `@interface` marker it is not: the members embed
 *              `Envelope` for its fields *and* implement `Base` for dispatch, and each
 *              narrows the inherited `kind` to the `const` the discriminator switches on
 *   `Envelope` a base that is not in the namespace of everything that extends it
 *
 * `typescript-json-schema` resolves every inherited member into the subtype's own
 * properties and emits no `allOf`, so none of this survives into the schema on its own:
 * the relation is read off the AST (`json-schema/index.ts`) and stamped back as the
 * `extends` keyword, which is the only thing the Go and Java emitters ever see of it.
 *
 * `Registry` names two of the types in a `GenApi` signature so the fixture also compiles
 * as a boundary — see the `inherit` case in `go-build.test.ts`. It names the *subtypes*:
 * a base is abstract, and API016 refuses one in a signature.
 */
export namespace GenApi {
  /** @singleton */
  export interface Registry {
    put: (store: GenModel.Config.LocalStore) => void;
    get: () => GenModel.Config.RemoteStore;
  }
}

export namespace GenModel {
  export namespace Meta {
    /** What every payload carries, wherever it is declared. */
    export type Envelope = {
      kind: string;
      /** @TJS-type integer */
      version: number;
    };
  }

  export namespace Config {
    /** The base, extended twice below and therefore abstract. */
    export interface Store {
      src: string;
      /** @default 8080 */
      port?: number;
      /** @optional */
      label?: string;
    }

    /** The `interface` spelling. */
    export interface LocalStore extends Store {
      path: string;
    }

    /** The `type` spelling of the same relation. */
    export type RemoteStore = Store & {
      host: string;
      /** @TJS-type integer */
      retries: number;
    };
  }

  export namespace Command {
    /**
     * The namespace's polymorphic base, which is a different relation: it carries
     * dispatch, `Envelope` carries fields.
     * @interface
     * @discriminator kind
     */
    export type Base = {
      kind: string;
    };

    /** Inherited fields *and* the marker, with `kind` narrowed to what dispatch reads. */
    export type OpenStore = Meta.Envelope & {
      kind: "OpenStore";
      src: string;
    };

    export type CloseStore = Meta.Envelope & {
      kind: "CloseStore";
      /** @optional */
      reason?: string;
    };
  }
}
