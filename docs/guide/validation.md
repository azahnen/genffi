# Validation

genffi checks the input before it generates from it. Every check is an **error** —
there is no warning level, because a rule only earns a place here once generating
anyway would be worse than refusing.

## The `strict` flag

```ts
generate({ source: "./defs.ts", strict: true /* … */ });
```

| `strict`        | Behavior                                                                                                                           |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| unset (default) | The input is still checked and the diagnostics are still returned from `generate()`, but nothing is thrown and nothing is printed. |
| `true`          | The first stage that reports anything throws all of that stage's diagnostics at once, before writing any files.                    |

The default is off on purpose: adding a rule must never break an existing consumer's
build. You opt in when you are ready to act on what it finds.

```ts
const { diagnostics } = generate({ source: "./defs.ts", go: {/* … */} });

if (diagnostics.length > 0) {
  console.warn(diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
}
```

`Diagnostic` is `{ code, message, file?, line? }`. The `code` is stable and never
reused, so it is safe to match on. A code can be **retired** when the problem it reported
stops being one — it then disappears from the tables below and is never issued again, so
matching on it keeps working and simply never fires. `FOLD003` (a `@fold` declared above its
producer, ordered rather than rejected) is one; `CFG005`, `MDL004` and `MDL005` are noted
below where their rows used to be.

### Migrating

1. Run once without `strict` and look at `diagnostics`.
2. Fix, or decide each finding is acceptable for now.
3. Turn `strict` on so it cannot regress.

The CLI has `strict` **on by default**, so this migration only applies to `generate()`
callers — and genffi's own examples all run strict.

## Stages

Checks run in stages, and under `strict` the first failing stage stops the run.
Within a stage everything is collected — a config with four problems reports all four at
once.

1. **configuration** — the `Cfg` object. Nothing downstream is meaningful if the source
   path is wrong.
2. **TypeScript** — the compiler's own diagnostics for the source file.
3. **input** — the `GenApi` and `GenModel` rules, together.

---

## Configuration

| Code     | Meaning                                                                                                                                                                      |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CFG001` | `source` is missing or empty.                                                                                                                                                |
| `CFG002` | `source` is not a `.ts` file.                                                                                                                                                |
| `CFG003` | `source` does not exist. Paths resolve against the current working directory, which the message reports.                                                                     |
| `CFG004` | No target configured — at least one of `schema`, `ts`, `java`, `go`.                                                                                                         |
| `CFG005` | _Retired._ It required a `basePath` on every target; `path` replaced it and defaults to the target's own key, so the shape it reported cannot occur.                         |
| `CFG006` | `java` selects no generator — neither `pkg` (the `GenModel` records) nor `api` (the `GenApi` binding).                                                                       |
| `CFG007` | `go` has no `module`.                                                                                                                                                        |
| `CFG008` | `go.cgo` or `go.impl` without `go.api`. Both are only read when `api` is set, so today this configuration silently generates nothing for either.                             |
| `CFG009` | `ts` without `schema` and without `ts.api`. The generated validators import the emitted `schema.json` at runtime, and nothing else writes it.                                |
| `CFG010` | `java.api.pkg` set equal to `java.pkg`. A `GenModel` and a `GenApi` type of the same name would write the same file, the second overwriting the first.                       |
| `CFG011` | `go` is configured but selects no generator. Unlike `java`, every Go target hangs off a sub-key, so a bare `go` block writes nothing at all.                                 |
| `CFG012` | `java.api` without `java.pkg` and without `java.api.pkg`. The binding's package defaults to `<java.pkg>.api`, so with the model half off there is nothing to derive it from. |
| `CFG013` | `GenApi` names a `GenModel` type, but `go.api` has no `go.model` / `java.api` has no `java.pkg`. The api, wrapper and binding all import the generated model.                |

`CFG013` is reported from the api stage rather than with the rest of these: `validateCfg`
runs before the source is read, and until it is there is no way to know whether any model
type is named at all.

A retired code is **not reused**. The row stays so that an old build log naming it can
still be looked up.

`java` has **two independent halves**: `java.pkg` selects the `GenModel` records,
`java.api` the `GenApi` binding, and either alone is a complete configuration. So a
definitions file declaring no `GenModel` at all is fine as long as `java.pkg` is unset —
that is what makes `MDL001` below not apply to an api-only build.

`ts` works the same way with `ts.api`: without `schema` it emits the Node binding alone,
which needs neither the schema (so no `CFG009`) nor a `GenModel` (so no `MDL001`).

`go.pkgPrefix` may be omitted or `""` — both mean "no package prefix", which is what the
real downstream consumer uses. Neither is ever reported.

## TypeScript

| Code    | Meaning                                                                                         |
| ------- | ----------------------------------------------------------------------------------------------- |
| `TS001` | A syntactic or semantic diagnostic in the source file, reported verbatim with its `TS…` number. |

This gate runs **before** anything is extracted, and it matters more than it looks: a source
that does not typecheck degrades silently otherwise, because an unresolved type name still
prints and still passes the "capitalized, so assume it is declared" test every custom type
relies on.

## `GenApi`

| Code      | Meaning                                                                                                                                                                               | See                                                                               |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `API001`  | No `GenApi` interfaces, but `go.api`, `java.api` or `ts.api` is configured.                                                                                                           | [contract §1](api-contract.md#1-recognition)                                      |
| `API002`  | A type the C boundary cannot express: a function-typed parameter, a union, an inline object type. Read correctly — it is the _shape_ that is unsupported, not the reading.            | [§2](api-contract.md#2-method-signatures)                                         |
| `API003`  | A generic type.                                                                                                                                                                       | [§3](api-contract.md#3-types)                                                     |
| `API004`  | A capitalized type that resolves to nothing declared in `GenApi`.                                                                                                                     | [§3](api-contract.md#custom-types)                                                |
| `API005`  | An interface with no lifecycle tag. The wrapper would call through a variable `InitLibrary` never declares.                                                                           | [§4](api-contract.md#4-lifecycle-tags)                                            |
| `API006`  | An interface with more than one lifecycle tag.                                                                                                                                        | [§4](api-contract.md#4-lifecycle-tags)                                            |
| `API007`  | A member absent from the generated FFI because its type is not a signature genffi can read. Usually a data property on a behavioral interface.                                        | [§2](api-contract.md#2-method-signatures)                                         |
| `API008`  | `void` in parameter position.                                                                                                                                                         | [§3](api-contract.md#basic-types)                                                 |
| `API009`  | A parameter named after an identifier the wrapper introduces.                                                                                                                         | [§8](api-contract.md#8-reserved-names)                                            |
| `API010`  | Two methods exporting the same `<Interface>_<Method>` C symbol.                                                                                                                       | [§8](api-contract.md#8-reserved-names)                                            |
| `API011`  | An array of `Uint8Array`. Every array carries one length for the whole array, and these elements each need their own.                                                                 | [§3](api-contract.md#length-carrying-types)                                       |
| `API012`  | An `int` alias declared without its brand. It resolves back to `number`, so every use of it degrades to `float64` with nothing to detect it.                                          | [§3](api-contract.md#int-is-a-marker-alias-you-declare-api012)                    |
| `API013`  | A `GenModel` reference the model does not declare at the required depth, or an `@interface` base with no `@discriminator` — nothing can decode one.                                   | [§3](api-contract.md#model-types)                                                 |
| `API014`  | An array of a `GenModel` type. One JSON payload crosses per value; wrap the array in a model type of its own.                                                                         | [§3](api-contract.md#model-types)                                                 |
| `API015`  | A `GenModel` type as a field of a `GenApi` `export type`, whose fields all cross by value in a C struct.                                                                              | [§3](api-contract.md#model-types)                                                 |
| `API016`  | A `GenModel` type another model type extends. A base is abstract — a Java interface with nothing to instantiate on decode. Name a subtype.                                            | [model §3](model-contract.md#a-base-is-abstract)                                  |
| `HDL001`  | A `@handle` interface no method returns, so no handle can be created.                                                                                                                 | [§4](api-contract.md#handle)                                                      |
| `FOLD001` | A `@fold` type produced by two methods. Only one chain is recorded; the other path does not exist at the C boundary. Most often caused by `extends` on a fold producer.               | [§5 R3/R4](api-contract.md#5-fold-rules)                                          |
| `FOLD002` | A `@fold` interface no method returns.                                                                                                                                                | [§5](api-contract.md#5-fold-rules)                                                |
| `FOLD004` | A parameter name repeated along a fold chain, or — with `java.api` or `ts.api` — one colliding with the field the generated fold class holds its root handle in.                      | [§5 R2](api-contract.md#r2--parameter-names-must-be-unique-along-a-chain-fold004) |
| `ASY001`  | `Promise` in a parameter position. Only a return type makes a method asynchronous.                                                                                                    | [§7](api-contract.md#7-async-methods)                                             |
| `ASY002`  | A `Promise` genffi could not read — bare, nested, or with a union inside it. Reported ahead of `API003`, since a promise is a generic and that message would mislead.                 | [§7](api-contract.md#7-async-methods)                                             |
| `ASY003`  | An async method returning a `@fold` type. A fold producer has no C export, so there is nothing to await.                                                                              | [§7](api-contract.md#7-async-methods)                                             |
| `ASY004`  | An async closer. The handle slot is released by the call, and an awaited release leaves it live for an unbounded time.                                                                | [§7](api-contract.md#7-async-methods)                                             |
| `ASY005`  | `Promise` as a field of an `export type`. Asynchrony belongs to behavior, not to data.                                                                                                | [§7](api-contract.md#7-async-methods)                                             |
| `CB001`   | A `@listener` method that answers back — a non-`void` return or `@optional` — without `@throws`. The round trip can fail with no value to report, and `@throws` is where that goes.   | [callbacks §2](callbacks.md#2-fire-and-forget-or-answering-back)                  |
| `CB002`   | A `@listener` method returning a `Promise`. The future registry is for downcalls; a callback that answers does so by blocking.                                                        | [callbacks §2](callbacks.md#2-fire-and-forget-or-answering-back)                  |
| `CB003`   | A `@listener` anywhere but an inbound parameter — a return, a struct field, an array element, or a parameter of another listener.                                                     | [callbacks §3](callbacks.md#3-where-a-listener-may-appear)                        |
| `CB004`   | A `@listener` no method takes, so nothing can ever install one.                                                                                                                       | [callbacks §3](callbacks.md#3-where-a-listener-may-appear)                        |
| `CB005`   | `@scoped` with nothing to scope — a method taking no `@listener`, or a `@fold` producer, which makes no native call for a registration to be scoped to.                               | [callbacks §1](callbacks.md#scoped--when-you-do-not-need-the-token)               |
| `CB006`   | A two-way `@listener` method answering with a `@handle` or a `@fold`. The answer travels inwards, so neither has a meaning in that direction.                                         | [callbacks §2](callbacks.md#2-fire-and-forget-or-answering-back)                  |
| `JAVA001` | A name that is legal TypeScript and reserved in Java, so the generated binding would not compile. Only reported when `java.api` is configured.                                        | [Java binding](java-binding.md)                                                   |
| `NODE001` | A name the generated Node binding declares or uses itself, such as `FfiError`, `Registration` or `Promise`, so it would shadow or collide. Only reported when `ts.api` is configured. | [Node binding](node-binding.md#types)                                             |
| `NODE002` | A signature names a `GenModel` type, but `GenModel` is not exported. The Node binding imports those types from the definitions file. Only reported when `ts.api` is configured.       | [Node binding](node-binding.md#model-types)                                       |

## `GenModel`

Model rules only run when a model-consuming target (`schema`, `ts`, `java.pkg`,
`go.model`) is configured. `java.pkg` rather than `java`: the Java target's `api` half
comes from `GenApi` and consumes no model, so `java: { api: { pkg } }` reports none of
these.

| Code     | Meaning                                                                                                                                          | See                                                |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| `MDL001` | No `GenModel` namespaces, but a model target is configured.                                                                                      | [contract §1](model-contract.md#1-recognition)     |
| `MDL002` | A type declared directly under `GenModel` rather than one namespace deep. It reaches the schema but generates no Java record and no Go struct.   | [§1](model-contract.md#the-depth-rule-must-mdl002) |
| `MDL003` | A type in a namespace whose `@interface` base declares `@discriminator`, but which has no such property.                                         | [§4](model-contract.md#4-polymorphism)             |
| `MDL006` | An `extends` clause naming a type the model does not declare, or one in a reserved namespace.                                                    | [§3](model-contract.md#rules)                      |
| `MDL007` | An `extends` clause naming an `@interface` base. That is the polymorphic marker — a Go interface, with no fields to inherit.                     | [§3](model-contract.md#rules)                      |
| `MDL008` | An inheritance cycle. Go rejects the recursive type, Java the cyclic hierarchy.                                                                  | [§3](model-contract.md#rules)                      |
| `MDL009` | More than one base. Only the first is rendered, in both targets.                                                                                 | [§3](model-contract.md#rules)                      |
| `MDL010` | A subtype redeclaring an inherited property with another type. The Java record cannot then implement the accessor the base's interface declares. | [§3](model-contract.md#rules)                      |

**MDL004** and **MDL005** are retired. Both policed a naming convention for the
`validate<Ns>` dispatcher that no longer exists — a dispatcher is generated from the
annotations, whatever the namespace and base are called, and a namespace with no
discriminated base is an ordinary shape rather than a mistake. The numbers are not reused.

---

Adding a rule is a contributor's task rather than a consumer's — the checklist is in
[`CONTRIBUTING.md`](../../CONTRIBUTING.md).
