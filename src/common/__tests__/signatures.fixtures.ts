/**
 * Fixture for the signature grammar the extractor accepts, and — just as importantly —
 * for what it refuses.
 *
 * `parseFunction` reads signatures through the TypeScript checker
 * (`getSignaturesOfType`), so each parameter and the return type arrive as resolved
 * types. The three members of `Rejected` are the shapes that used to defeat the regex it
 * replaced (#17), and they are still not supported — the difference is that they are now
 * read *correctly* and reported, rather than silently corrupted:
 *
 *   - a function-typed parameter: extracted verbatim as `(value: string) => void`, which
 *     has no C representation → API002. The regex read the parameter's own return type as
 *     the method's, and the emitter threw `Unknown type: (value`.
 *   - a union return: extracted whole as `string | undefined` → API002. The regex
 *     truncated it to `string` and lost the optionality without a word.
 *   - a non-function property: not callable, so it is dropped and reported → API007.
 *
 * The tests pin all three. A shape that starts generating instead of reporting means the
 * accepted surface moved, which is a contract change, not a refactor.
 */
namespace GenApi {
  export type Cfg = {
    label: string;
  };

  /** @singleton */
  export interface Accepted {
    none: () => string;
    one: (a: string) => void;
    many: (a: string, b: number, c: bigint, d: boolean) => Cfg;
    bytesIn: (payload: Uint8Array) => void;
    bytesOut: () => Uint8Array;
    listIn: (names: string[]) => void;
    listOut: () => string[];
  }

  /**
   * Every member here is refused. Each is a shape a user could plausibly write.
   * @singleton
   */
  export interface Rejected {
    /** Nested parens: read whole now, and still not representable. */
    callback: (onDone: (value: string) => void) => void;

    /** Union return: read whole now, so the optionality is no longer lost silently. */
    union: () => string | undefined;

    /** An inline object type: readable, but nothing declares the struct it would be. */
    inline: (cfg: { label: string }) => void;

    /** Not a function at all — a data property on a behavioral interface. */
    label: string;
  }
}
