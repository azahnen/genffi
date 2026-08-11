/**
 * Fixture for the two type spellings the model pipeline has no `GenApi` counterpart for,
 * in every position that changes the emitted declaration:
 *
 *   `@TJS-type integer`   a plain 32-bit integer, since TypeScript has one numeric type
 *   `any` / `unknown`     a value genffi does not describe at all
 *
 * Both are properties of a `GenModel` type rather than of a `GenApi` one, and they have to
 * be: an unconstrained value has no C representation, so `GenApi` refuses it (API002) and
 * only the JSON leg can carry it.
 *
 * `typescript-json-schema` emits the *empty schema* for `any` and for `unknown` alike, so
 * every position below has to reach `ANY` from a schema carrying no `type` at all — which
 * is also what `@optional any` looks like, `{"optional": true}` being the whole of it.
 * The container cases are here because each one asks a different question: an array
 * element and a map value are read through their own recursive call, while the two object
 * forms differ only in whether TJS wrote `properties: {}` or omitted it.
 *
 * `Store` names the model type in both directions so the fixture also compiles as a
 * boundary — see the `any` case in `go-build.test.ts` — and every field crosses as part of
 * one JSON payload rather than on its own.
 */
export namespace GenApi {
  /** @singleton */
  export interface Store {
    put: (entry: GenModel.Data.Entry) => void;
    get: () => GenModel.Data.Entry;
  }
}

export namespace GenModel {
  export namespace Data {
    export type Entry = {
      /** The only way to say `int` in a model — `number` alone is a `float64`. */
      /** @TJS-type integer */
      version: number;

      /** Unconstrained, and the shape everything below is a variation of. */
      payload: any;

      /** `unknown` is the same schema, so it has to be the same type. */
      meta: unknown;

      /** Absent or unconstrained: `*any` in Go, `Optional<Object>` in Java. */
      /** @optional */
      extra?: any;

      /** The element is read through a second call, from `items: {}`. */
      values: any[];

      /** An index signature: no `properties` at all, and the value type is dropped. */
      attributes: { [key: string]: any };

      /** `object`, which TJS writes as an *empty* `properties` rather than none. */
      raw: object;
    };
  }
}
