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

## 3. Inheritance

`extends`, and the `&` that spells the same thing, are carried into every target:

```ts
namespace GenModel {
  export namespace Config {
    export interface Store {
      src: string;
      /** @default 8080 */
      port?: number;
    }

    export interface LocalStore extends Store {
      path: string;
    }

    /** The same relation, written as an intersection. */
    export type RemoteStore = Store & { host: string };
  }
}
```

| Target     | The base                                     | The subtype                                                        |
| ---------- | -------------------------------------------- | ------------------------------------------------------------------ |
| Go         | `type Store struct { … }`                    | embeds it: `type LocalStore struct { Store; Path string … }`       |
| Java       | `public interface Store { String src(); … }` | `public record LocalStore(…) implements Store`                     |
| TypeScript | its own validator                            | its own validator                                                  |
| Schema     | its own definition                           | a flat definition listing every inherited property, plus `extends` |

A base may live in another namespace — `Meta.Envelope` is extended from anywhere — and a
chain works, each type naming its direct parent.

### A base is abstract

Being extended is what makes a type a base; there is no annotation. And a base is
**abstract**, because Java leaves no other option: a record cannot extend anything, so the
only way a subtype can _be_ its supertype and stay a record is for the supertype to be an
interface. Which means:

- it has no Java constructor, and it is not one of the namespace's `@interface` members
- naming it in a `GenApi` signature is refused **(API016)** — Jackson would have nothing to
  instantiate. Name a subtype instead.

In Go the same type is an ordinary struct, since Go has no abstract to be.

### What is inherited, and what is not

**The Java subtype still declares every inherited component itself.** That is the record
shape rather than a choice genffi makes: `record LocalStore(String src, Double port,
String path)`. What the interface adds is the type relation — `Store s = local;` compiles —
which is the half Java can express. Go is the other way round: the embedded struct really
does carry the fields, and promotion is what makes `local.Src` work.

The **JSON is identical either way**. Go embeds without a `json` tag, which is the form
`encoding/json` inlines, and the schema definition lists every inherited property rather
than composing with `allOf` — so a subtype validates on its own, `additionalProperties`
keeps working, and no consumer of `schema.json` has to understand the relation.

A subtype may **narrow** an inherited property, which is how it combines with
[polymorphism](#4-polymorphism): `kind: "OpenStore"` against the base's `kind: string`
becomes a fixed accessor in Java and a field of the subtype's own in Go, shadowing the
embedded one — including on the wire, where `encoding/json` prefers the shallower field.
Redeclaring it as a _different type_ is refused **(MDL010)**.

### Rules

| Rule                                                   | Code       |
| ------------------------------------------------------ | ---------- |
| The base must be a `GenModel` type in `cfg.source`     | **MDL006** |
| The base must not be annotated `@interface`            | **MDL007** |
| No cycles                                              | **MDL008** |
| One base — a second is recorded but not rendered       | **MDL009** |
| No redeclaring an inherited property with another type | **MDL010** |

MDL007 is the one worth spelling out: `@interface` marks the _polymorphic_ base, which is
a Go interface and carries no fields to inherit. The two mechanisms are different
relations and compose freely — a type can extend one type for its fields while
implementing the namespace's marker for dispatch — but the same type cannot be both.

---

## 4. Polymorphism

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
`$ref`-linked definitions in the schema — plus a [dispatcher](#5-dispatchers) in each.

The base describes what the members have in common; it does not _give_ it to them. To
share the declaration as well, extend a plain type for the fields and let the
`@interface` base go on carrying the dispatch — the two compose, and a member that does
both embeds one and implements the other. See [§3](#3-inheritance).

---

## 5. Dispatchers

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
