/**
 * Fixture for `interface B extends A` under `Ts2xApi`, and for the `export namespace`
 * form.
 *
 * The extraction reads `nodeType.getProperties()`, which returns inherited members, so
 * `extends` *flattens*: the subinterface carries the parent's methods as if it had
 * declared them, and every target emits them again under the subinterface's own name.
 * That is what makes `BlobWriter_Path` and `BlobReader_Path` two separate C exports in
 * the downstream consumer.
 *
 * The `export` on the namespace makes this file a module rather than a script, which
 * the other fixtures are not. It must not matter: the namespace is matched on the
 * fully-qualified name after `getFullyQualifiedName` strips the `"file".` prefix.
 */
export namespace Ts2xApi {
  /** @singleton */
  export interface Reader {
    read: () => string;
    size: () => bigint;
  }

  /** @singleton */
  export interface Writer extends Reader {
    write: (content: string) => void;
  }
}
