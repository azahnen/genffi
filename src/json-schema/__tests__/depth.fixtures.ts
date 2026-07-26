/**
 * Fixture for the namespace-depth rule on the model side.
 *
 * `generateJsonSchema` derives the namespace list by keeping only symbols with three or
 * more dotted parts — `GenModel.<Ns>.<Type>`. A type declared directly under
 * `GenModel` has two, so it never becomes a namespace member. It still reaches
 * `schema.json`, which is what makes the failure quiet: the Java and Go model
 * generators both iterate `dataNs`, so they skip it and emit nothing for it, while the
 * schema target happily writes it out.
 */
namespace GenModel {
  /** Declared directly under `GenModel` — depth 2. */
  export type Flat = {
    label: string;
  };

  export namespace Config {
    /** Declared one namespace deep — depth 3, the supported shape. */
    export type Nested = {
      label: string;
    };
  }
}
