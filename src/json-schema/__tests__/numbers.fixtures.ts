/**
 * The four numeric shapes a model can express, in every position that matters.
 *
 * `typescript-json-schema` has no JSON Schema mapping for `bigint` and falls back
 * to `type: "number"`, which would silently cost precision above 2^53 — and would
 * disagree with `GenApi`, where `bigint` becomes `int64`.
 */
namespace GenModel {
  export namespace Config {
    export type Numbers = {
      plain: number;
      plains: number[];

      /** @TJS-type integer */
      counted: number;

      /**
       * @TJS-type integer
       * @TJS-format int64
       */
      explicit: number;

      big: bigint;
      bigs: bigint[];
    };
  }
}
