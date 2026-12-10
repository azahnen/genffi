# genffi documentation

Two parts, two audiences.

**[`guide/`](./guide) — using genffi.** What it can do, how to make it do that, and the exact
rules your definitions file and config must satisfy. This is the **contract**: if the
[README](../README.md) and these documents disagree, these are right — please open an issue.

**[`design/`](./design) — changing genffi.** How the pipeline is put together, why it is shaped
that way, what a change must not break, and how any of it is verified.

## Using genffi

| Document                                        | Answers                                                                              |
| ----------------------------------------------- | ------------------------------------------------------------------------------------ |
| [Getting started](guide/getting-started.md)     | Empty directory to a working call across the boundary — what do I do, in order?      |
| [Use cases](guide/use-cases.md)                 | Which shape of input do I want, and which example shows it?                          |
| [Examples](../examples/README.md)               | Which file do I read first, what does each one show, and how do I run it?            |
| [`GenApi` contract](guide/api-contract.md)      | What may I write in the API namespace, and what does each tag generate?              |
| [`GenModel` contract](guide/model-contract.md)  | What may I write in the model namespace, and what does each keyword mean per target? |
| [CLI](guide/cli.md)                             | How do I run genffi, and where does the config file go?                              |
| [Configuration](guide/configuration.md)         | What does each `Cfg` field do, what depends on what, and where does the output land? |
| [Validation](guide/validation.md)               | What does this diagnostic code mean, and how do I fix it?                            |
| [Callbacks](guide/callbacks.md)                 | How does the library call back into me, and what does a `@listener` cost?            |
| [Memory ownership](guide/memory-ownership.md)   | I am writing the binding on the other side of the FFI. What do I have to free?       |
| [Java binding](guide/java-binding.md)           | What does the generated Java caller look like, and what does it need to run?         |
| [Node binding](guide/node-binding.md)           | What does the generated Node caller look like, and what does it need to run?         |
| [Known limitations](guide/known-limitations.md) | Is this a bug or am I holding it wrong?                                              |

## Changing genffi

| Document                                      | Answers                                                                          |
| --------------------------------------------- | -------------------------------------------------------------------------------- |
| [Architecture](design/overview.md)            | How does a definitions file become code in four languages, and what lives where? |
| [Design decisions](design/decisions.md)       | Why is it this way, and what did the alternative cost?                           |
| [Invariants](design/invariants.md)            | What will my change quietly break, and what catches it if it does?               |
| [The Node binding](design/node-binding.md)    | Why is the Node target built this way, and what did the implementation change?   |
| [How genffi is verified](design/testing.md)   | Which suite proves what, and where does a new shape belong?                      |
| [Rule enforcement map](design/enforcement.md) | I am changing this documented rule — what else has to move?                      |

Contribution mechanics — commits, hooks, the checklist for adding a diagnostic — are in
[`CONTRIBUTING.md`](../CONTRIBUTING.md).

## Conventions in the guide

**MUST**, **MUST NOT**, **SHOULD** and **MAY** are used in the
[RFC 2119](https://www.rfc-editor.org/rfc/rfc2119) sense. A **MUST** is a rule genffi either
enforces or would produce broken output without; a **SHOULD** is a rule you can break knowingly.

Rules that genffi checks carry their diagnostic code, e.g. **(FOLD001)**. Those are only
reported when [`strict`](guide/validation.md#the-strict-flag) is set; the rule holds either way.

Which source implements a rule and which test pins it is deliberately **not** in the guide — it
is in [design/enforcement.md](design/enforcement.md), so that the guide reads as a contract
rather than as a tour of the implementation.

Markdown here **is** auto-formatted: `oxfmt` reflows these files along with the TypeScript, and
`npm run lint:check` fails on a table that is not aligned.
