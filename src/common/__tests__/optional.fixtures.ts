/**
 * Fixture for `@optional` on a *model* property, in every position the annotation has to
 * survive — which is not the same set as the positions it used to survive in.
 *
 * Two things went wrong, and each shape below pins one of them:
 *
 *   - **A `$ref` property lost the annotation before any target saw it.** `optional` is a
 *     user validation keyword, and `typescript-json-schema` rebuilds a property whose type
 *     is a reference as `{$ref, ...annotations}` against a *fixed* whitelist —
 *     `description`, `default`, `examples`, `title`, `$ref`. So `sub` and `level` arrived
 *     as bare references and rendered as the plain type, with nothing in `schema.json` to
 *     explain it. `src/json-schema/index.ts` reads them back off the AST.
 *   - **A container property carried the annotation but was rendered without it.**
 *     `getType` returned from its array and map branches before the `optional` check, so
 *     `tags` and `extras` were `[]string` / `map[string]any` rather than pointers to them.
 *
 * The scalar, `any` and inherited cases are the ones that already worked; they are here so
 * a fix to the two above cannot quietly cost them. `Store` names the type in both
 * directions so the fixture is also a compilable boundary.
 */
export namespace GenApi {
  /** @singleton */
  export interface Store {
    put: (entry: GenModel.Data.Entry) => void;
    get: () => GenModel.Data.Entry;
  }
}

export namespace GenModel {
  export namespace Enums {
    export enum Level {
      LOW = "LOW",
      HIGH = "HIGH",
    }
  }

  export namespace Data {
    export type Nested = {
      id: string;
    };

    export type Base = {
      /** Declared on the base, flattened into the subtype: the keyword has to follow. */
      /** @optional */
      note?: string;

      /** The same, one reference deep — the case that needs both halves of the fix. */
      /** @optional */
      origin?: Nested;
    };

    export type Entry = Base & {
      /** The plain case, which never broke. */
      /** @optional */
      label?: string;

      /** A reference to another model type. */
      /** @optional */
      sub?: Nested;

      /** A reference into the reserved `Enums` namespace. */
      /** @optional */
      level?: Enums.Level;

      /** A list that may be absent, as opposed to an empty one. */
      /** @optional */
      tags?: string[];

      /** An index signature, whose value type the model pipeline drops either way. */
      /** @optional */
      extras?: { [key: string]: string };

      /** No type of its own, so the wrapper is all there is to render. */
      /** @optional */
      payload?: any;

      /** An array *of* references: the annotation was never at risk here. */
      /** @optional */
      history?: Nested[];

      /** Required, and the one field that must come out unwrapped. */
      kind: string;
    };
  }
}
