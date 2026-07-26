/**
 * Fixture for `JAVA001` — names that are perfectly legal TypeScript and reserved in
 * Java, so only the generated binding breaks and only when `java.api` is configured.
 *
 * Every name below is a Java keyword that is *not* a JavaScript one, which is the whole
 * category the rule exists for: `class` or `new` would already be a TypeScript syntax
 * error, and the ones that get through are exactly the ones nothing else catches.
 *
 * One per position `validateJavaNames` walks — struct, property, enum, member,
 * interface, method, parameter — so a position dropped from the walk fails here rather
 * than surfacing as a `javac` error in a consumer's build.
 *
 * Deliberately clean under every *other* rule: the only diagnostics this file produces
 * are JAVA001s, which is what lets the test assert the whole list.
 */
export namespace GenApi {
  export enum transient {
    native = "native",
  }

  export type final = {
    synchronized: string;
    mode: transient;
  };

  /** @singleton */
  export interface strictfp {
    goto: (assert: string) => final;
  }
}
