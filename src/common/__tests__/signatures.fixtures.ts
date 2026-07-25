/**
 * Fixture for the signature grammar `parseFunction` accepts, and — just as
 * importantly — for what it silently drops.
 *
 * `parseFunction` matches `/\(([^)]*)\)\s*=>\s*([^\s]+)/` against the printed type.
 * The `Rejected` interface below shows that this fails in three different ways, and
 * that only one of them is the "silently dropped" case the parser is usually described
 * as having — the other two produce a *corrupted* signature that reaches the emitters:
 *
 *   - a function-typed parameter: the `[^)]*` group stops at the first `)`, so the
 *     parameter's own return type is read as the method's
 *   - a union return: `[^\s]+` stops at the first space, so the union is truncated to
 *     its first member and the optionality is lost
 *   - a non-function property: no `=>`, no match, `null`, filtered away
 *
 * The tests pin all three. They are a contract, not an accident, and they are what
 * will tell you which mode moved when the parser is replaced.
 */
namespace Ts2xApi {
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
   * Every member here is dropped by the regex. Each is a shape a user could
   * plausibly write.
   * @singleton
   */
  export interface Rejected {
    /** Nested parens: the `[^)]*` param group stops at the first `)`. */
    callback: (onDone: (value: string) => void) => void;

    /** Union return: `[^\s]+` stops at the space before `|`. */
    union: () => string | undefined;

    /** Not a function at all — a data property on a behavioral interface. */
    label: string;
  }
}
