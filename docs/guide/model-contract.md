# The `GenModel` contract

Everything genffi turns into data types. Drives the JSON Schema, Java records and
interfaces, the Go model, and the TypeScript (Ajv) validators.

A `GenModel` type may also be named as a parameter or return type of a `GenApi` method, in
which case it crosses the FFI boundary as JSON — see
[api-contract § Model types](api-contract.md#model-types).

This document is the exact rule set. [Use case A6](use-cases.md#a6--model-only) is the
model-only shape, where genffi is a plain DTO generator with no boundary at all.

---

## 1. Recognition

The namespace is spelled **`GenModel`** and, like `GenApi`, is matched as a literal
string prefix — a misspelling generates an empty schema rather than an error.

- Only symbols in **the file named by `cfg.source`** are collected. Model types
  imported from another file are invisible, with no diagnostic.
- Both `namespace` and `export namespace` work.

### The depth rule (MUST) **(MDL002)**

A model type **MUST** be nested **exactly one namespace deep**:

```ts
namespace GenModel {
  export namespace Config {      // <- required
    export type StoreConfig = { … };
  }
}
```

Namespace membership is decided by counting dotted parts: `GenModel.<Ns>.<Type>` has
three, so it is a member of `<Ns>`. A type declared directly under `GenModel` has only
two.

The failure is quiet rather than loud. The depth-2 type **does** appear in
`schema.json`, so a glance at the output looks right — but the Java and Go model
generators only walk namespaces, so neither emits anything for it. You get a schema
entry, no record, and no struct.

### Reserved namespace names

`Consts` and `Enums` are **reserved**. They are collected like any other namespace and
then excluded from the data namespaces, which is what routes them to the dedicated
per-target paths — a Java `Identifiers` interface, Go `consts.go` and `enums.go` —
instead of a record or struct per member. Use them for that; do not use them for
ordinary data types.

One asymmetry to know about: the **TypeScript validators do not exclude them**, so a
`GenModel.Enums.LogLevel` still produces a `validateEnumsLogLevel` export.

---

## 2. Annotations

Written as JSDoc tags on the type or property. Unlike the `GenApi` tags these are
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

| Keyword             | Meaning                                                                                                                                            |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@TJS-type integer` | A 32-bit integer — `int` in Go, `Integer` in Java. **This is how the model pipeline expresses a plain int**, and it has no equivalent in `GenApi`. |

**Every tag for one property goes in one comment block.** That is a rule of the language
rather than of genffi — TypeScript keeps only the block immediately above the declaration —
and it is quiet when broken, because the surviving block still generates something
plausible:

```ts
/**
 * How many workers to start.
 * @TJS-type integer
 * @default 4
 */
workers?: number;         // {"type": "integer", "default": 4} — both tags

/** @TJS-type integer */
/** @default 4 */
workers?: number;         // {"type": "number", "default": 4} — a Double, silently
```

Repeating the `/** … */` is fine for a description plus **one** tag, which is what several
fixtures in this repository do; it is only a second tag that gets dropped.

### The type mapping

What each TypeScript spelling becomes. There is no `GenApi`-style rejection list here — a
model type crosses as JSON, so the constraint is what JSON Schema can say rather than what
C can carry:

| TypeScript                       | JSON Schema                         | Go               | Java                           |
| -------------------------------- | ----------------------------------- | ---------------- | ------------------------------ |
| `string`                         | `"string"`                          | `string`         | `String`                       |
| `number`                         | `"number"`                          | `float64`        | `Double`                       |
| `number` + `@TJS-type integer`   | `"integer"`                         | `int`            | `Integer`                      |
| `bigint`                         | `"integer"`, `format: "int64"`      | `int64`          | `Long`                         |
| `boolean`                        | `"boolean"`                         | `bool`           | `Boolean`                      |
| `T[]`                            | `"array"`                           | `[]T`            | `java.util.List<T>`            |
| `{ [key: string]: T }`, `object` | `"object"` with no named properties | `map[string]any` | `java.util.Map<String,Object>` |
| **`any`, `unknown`**             | `{}` — the empty schema             | `any`            | `Object`                       |
| another `GenModel` type          | `$ref`                              | its struct       | its record                     |
| `Enums.X`                        | `$ref` into `Enums`                 | its string type  | `Identifiers.X`                |
| `Consts.X`                       | `$ref` into `Consts`                | a const accessor | an `Identifiers` accessor      |

`@optional` wraps whichever of those it is applied to: `*T` in Go, `Optional<T>` in Java —
so an `@optional any` is `*any` and `java.util.Optional<Object>`.

Two things the table implies and are worth saying out loud:

- **`any` and `unknown` are the same type here.** `typescript-json-schema` has no keyword
  for either and emits the empty schema for both, so genffi cannot tell them apart and does
  not pretend to. The emitted schema accepts any value, which is what the generated Ajv
  validator will enforce — that is, nothing.
- **A map's value type is dropped.** `{ [key: string]: string }` is
  `map[string]any` / `Map<String, Object>`, not `map[string]string`. The value type _is_
  in the schema (`additionalProperties`); no target reads it yet.

Both of these are model-only. `any` in a `GenApi` signature is reported as **API002**: an
unconstrained value has no C representation, and the JSON leg is the only thing that can
carry one.

### Defaults

`@default` **MUST** be a string, number, boolean or `null`. Objects and arrays are
rejected with an error rather than rendered, because the value is emitted by a
language-neutral string formatter that has no way to write a Go composite literal or a
Java `List.of(…)`.

### `bigint` in the model

`typescript-json-schema` has no JSON Schema mapping for `bigint` and settles on
`type: "number"`, which would make a 64-bit integer a lossy `double` in Go and Java —
while the very same `bigint` in `GenApi` correctly becomes `int64`. genffi rewrites it
to `{"type": "integer", "format": "int64"}` so the keyword means the same thing in both
pipelines.

---

## 3. Polymorphism

To get a discriminated union across every target:

1. declare a base type annotated `@interface` and `@discriminator <prop>`
2. give every concrete type a `const`-valued property of that name

```ts
namespace GenModel {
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
**(MDL003)** — without it, dispatch cannot tell it from its siblings. The base is found by
its `@interface` annotation, not by being called `Base`.

This yields a Jackson `@JsonSubTypes` interface in Java, a marker interface in Go, and
`$ref`-linked definitions in the schema — plus a [dispatcher](#4-dispatchers) in each.

---

## 4. Dispatchers

A discriminated base gets a dispatcher in every target that has one, generated from the
`@interface` and `@discriminator` annotations and from nothing else. There is **no naming
convention**: the namespace and the base may be called anything.

| Target     | What you get                                                                      |
| ---------- | --------------------------------------------------------------------------------- |
| TypeScript | `validate<Ns>(data)`, branching on the discriminator                              |
| Go         | `Unmarshal<Base>(data []byte) (<Base>, error)` in `json.go`, plus `Marshal<Base>` |
| Java       | Jackson's `@JsonTypeInfo` / `@JsonSubTypes` on the generated interface            |

The base itself is never one of the branches: it describes what the members have in
common, so dispatching to it would accept every one of them.

A namespace whose members are plain data has nothing to branch on and gets no dispatcher.
That is an ordinary shape rather than a mistake, and nothing reports it — its members
still get their per-type validators, and `Marshal<T>` / `Unmarshal<T>` for each concrete
type.

### The Go marshalers

`Marshal<T>` / `Unmarshal<T>` are emitted into `<go.model.pkg>/json.go` for **every** model
type, whether or not any `GenApi` method names one — the discriminator switch is the Go
counterpart of what Java and TypeScript already had, and it is useful in a model-only
tree.

Two shapes, decided by what the Go type turned out to be:

- a **marker-interface** base (`@interface` with no union) is a Go `interface`, which
  `json.Unmarshal` has no concrete type to fill in. `Unmarshal<Base>` reads the
  discriminator first and decodes into the member it names; `Marshal<Base>` returns `nil`
  for a nil value, so a `@throws` call that failed crosses as a zero-length payload rather
  than four bytes of `null`.
- everything else — a plain type, or an `@interface` over a _union_, which arrives as
  `anyOf` and is emitted as a struct of embedded pointers — decodes directly.

`Marshal<T>` **panics** rather than returning an error: every field of a generated type is
JSON-representable by construction, so a failure is a bug in genffi and not a condition a
caller can act on.

A base with no `@discriminator` gets neither, since there is nothing to switch on —
and [API013](api-contract.md#what-is-not-allowed) refuses it in a `GenApi` signature.

### The TypeScript validators

The emitted `validate.ts` runs as generated — it imports nothing but `ajv` and the
`schema.json` path `generate()` computed for it, and genffi's own tests execute it on every
build. `ajv` is the consumer's to install; see [known-limitations](known-limitations.md).
