# The `Ts2xModel` contract

Everything genffi turns into data types. Drives the JSON Schema, Java records and
interfaces, the Go model, and the TypeScript (Ajv) validators.

For the narrative introduction see
[README § Defining a data model](../README.md#defining-a-data-model-ts2xmodel).

---

## 1. Recognition

The namespace is spelled **`Ts2xModel`** and, like `Ts2xApi`, is matched as a literal
string prefix — a misspelling generates an empty schema rather than an error.

- Only symbols in **the file named by `cfg.source`** are collected. Model types
  imported from another file are invisible, with no diagnostic.
- Both `namespace` and `export namespace` work.

### The depth rule (MUST) **(MDL002)**

A model type **MUST** be nested **exactly one namespace deep**:

```ts
namespace Ts2xModel {
  export namespace Config {      // <- required
    export type StoreConfig = { … };
  }
}
```

Namespace membership is decided by counting dotted parts: `Ts2xModel.<Ns>.<Type>` has
three, so it is a member of `<Ns>`. A type declared directly under `Ts2xModel` has only
two.

The failure is quiet rather than loud. The depth-2 type **does** appear in
`schema.json`, so a glance at the output looks right — but the Java and Go model
generators only walk namespaces, so neither emits anything for it. You get a schema
entry, no record, and no struct.

> `Enforced by:` `src/json-schema/index.ts` (the `split(".").length >= 3` filter),
> `src/java/index.ts`, `src/go/model.ts` (both gate on `dataNs`) ·
> `src/json-schema/__tests__/depth.fixtures.ts`

### Reserved namespace names

`Consts` and `Enums` are **reserved**. They are collected like any other namespace and
then excluded from the data namespaces, which is what routes them to the dedicated
per-target paths — a Java `Identifiers` interface, Go `consts.go` and `enums.go` —
instead of a record or struct per member. Use them for that; do not use them for
ordinary data types.

One asymmetry to know about: the **TypeScript validators do not exclude them**, so a
`Ts2xModel.Enums.LogLevel` still produces a `validateEnumsLogLevel` export.

> `Enforced by:` `src/common/schema.ts` (`constsNs`, `enumsNs`), `src/index.ts`
> (the `dataNs` filter) · `src/json-schema/__tests__/reserved.fixtures.ts`

---

## 2. Annotations

Written as JSDoc tags on the type or property. Unlike the `Ts2xApi` tags these are
carried through the JSON Schema as extra keywords, so they are visible to every
downstream target.

| Keyword                 | Type    | Meaning                                                                                                                                |
| ----------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `@interface`            | boolean | Marks the type as the namespace's polymorphic base. A bare `@interface` with no value is normalized to `true`.                         |
| `@discriminator <prop>` | string  | Names the property that tells subtypes apart — Jackson `@JsonSubTypes` in Java, a marker interface in Go.                              |
| `@optional`             | boolean | The field maps to `Optional<T>` in Java and `*T` in Go.                                                                                |
| `@hide`                 | boolean | The field is emitted as a hidden/`null` constant.                                                                                      |
| `@default <value>`      | scalar  | Applied in the generated constructor.                                                                                                  |
| `@javaContextInit`      | boolean | **Recognized and ignored.** Declared as a validation keyword but no generator reads it. See [known-limitations](known-limitations.md). |

Plus the `typescript-json-schema` natives, of which the useful one is:

| Keyword             | Meaning                                                                                                                                             |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@TJS-type integer` | A 32-bit integer — `int` in Go, `Integer` in Java. **This is how the model pipeline expresses a plain int**, and it has no equivalent in `Ts2xApi`. |

### Defaults

`@default` **MUST** be a string, number, boolean or `null`. Objects and arrays are
rejected with an error rather than rendered, because the value is emitted by a
language-neutral string formatter that has no way to write a Go composite literal or a
Java `List.of(…)`.

### `bigint` in the model

`typescript-json-schema` has no JSON Schema mapping for `bigint` and settles on
`type: "number"`, which would make a 64-bit integer a lossy `double` in Go and Java —
while the very same `bigint` in `Ts2xApi` correctly becomes `int64`. genffi rewrites it
to `{"type": "integer", "format": "int64"}` so the keyword means the same thing in both
pipelines.

> `Enforced by:` `src/json-schema/index.ts` (`validationKeywordsBoolean`,
> `normalizeBooleanKeywords`, `normalizeBigints`), `src/common/schema.ts`
> (`scalarValue`) · `src/json-schema/__tests__/schema.test.ts`

---

## 3. Polymorphism

To get a discriminated union across every target:

1. declare a base type annotated `@interface` and `@discriminator <prop>`
2. give every concrete type a `const`-valued property of that name

```ts
namespace Ts2xModel {
  export namespace Command {
    /**
     * @interface
     * @discriminator kind
     */
    export type Base = { kind: string };

    export type OpenStore = { kind: "OpenStore"; src: string };
    export type CloseStore = { kind: "CloseStore"; id: number };
  }
}
```

Every concrete type in the namespace **MUST** carry the discriminator property
**(MDL003)** — without it, dispatch cannot tell it from its siblings.

This yields a Jackson `@JsonSubTypes` interface in Java, a marker interface in Go, and
`$ref`-linked definitions in the schema.

---

## 4. The `Command` convention

The TypeScript validator target generates a `validateCommand(data)` dispatcher, but
only for a namespace named **exactly `Command`** holding a base type named **exactly
`Base`**. Both names are hard-coded. Rename either and the dispatcher is silently
omitted — the rest of the validators are still generated **(MDL004)**.

`Base` **MUST** be annotated `@discriminator <prop>`: the dispatcher tells the commands
apart by comparing that property against each type's `const`, so without one it has
nothing to branch on and is likewise omitted **(MDL005)**.

Two things currently stand between the emitted `validate.ts` and actually running it.
They are limitations of the target, not of your model:

- it imports `{ … } from "../index.ts"`, a barrel genffi never generates
- it imports `./schema.json` relative to the `ts` output directory, while the `schema`
  target writes wherever `schema.basePath` points

See [known-limitations](known-limitations.md). The JSON Schema, Java and Go outputs for
the command pattern are unaffected.

> `Enforced by:` `src/js/index.ts` (the `Command` / `Base` checks) ·
> `src/js/__tests__/index.test.ts`, `src/common/__tests__/validate.test.ts`
