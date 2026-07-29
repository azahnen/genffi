# genffi documentation

The [README](../README.md) is the overview: what genffi is for, what each target
produces, and how to get something generated. **These documents are the contract** —
the exact rules a definitions file and a genffi config must satisfy, including the ones
that are conventions rather than syntax.

If the README and these documents disagree, these documents are right. Please open an
issue.

## Reference

| Document                                  | Answers                                                                              |
| ----------------------------------------- | ------------------------------------------------------------------------------------ |
| [Use cases](use-cases.md)                 | Which shape of input do I want, and which example shows it?                          |
| [Examples](../examples/README.md)         | Which file do I read first, what does each one show, and how do I run it?            |
| [`GenApi` contract](api-contract.md)      | What may I write in the API namespace, and what does each tag generate?              |
| [`GenModel` contract](model-contract.md)  | What may I write in the model namespace, and what does each keyword mean per target? |
| [CLI](cli.md)                             | How do I run genffi, and where does the config file go?                              |
| [Configuration](configuration.md)         | What does each `Cfg` field do, what depends on what, and where does the output land? |
| [Validation](validation.md)               | What does this diagnostic code mean, and how do I fix it?                            |
| [Callbacks](callbacks.md)                 | How does the library call back into me, and what does a `@listener` cost?            |
| [Memory ownership](memory-ownership.md)   | I am writing the binding on the other side of the FFI. What do I have to free?       |
| [Java binding](java-binding.md)           | What does the generated Java caller look like, and what does it need to run?         |
| [Known limitations](known-limitations.md) | Is this a bug or am I holding it wrong?                                              |

## Conventions

**MUST**, **MUST NOT**, **SHOULD** and **MAY** are used in the
[RFC 2119](https://www.rfc-editor.org/rfc/rfc2119) sense. A **MUST** is a rule genffi
either enforces or would produce broken output without; a **SHOULD** is a rule you can
break knowingly.

Every normative rule ends with an `Enforced by:` line naming the source that implements
it and the test that pins it. If you change the behavior, that line tells you what
else has to move — and if a rule has no such line, treat it as description rather than
contract.

Rules that genffi checks carry their diagnostic code, e.g. **(FOLD001)**. Those are
only reported when [`strict`](validation.md#the-strict-flag) is set; the rule holds
either way.

Markdown here **is** auto-formatted — `oxfmt` reflows these files along with the
TypeScript, and `npm run lint:check` fails on a table that is not aligned. (`TODO.md` is
the exception, and only because it is gitignored and therefore out of scope.)
