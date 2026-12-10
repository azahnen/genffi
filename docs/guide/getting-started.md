# Getting started

From an empty directory to a Java program calling into a Go core, in five steps. Every command
here is real; the output below is what genffi actually writes for this input.

The reference for each step is linked as you reach it — this page is the order, not the detail.

---

## 1. Describe the boundary

One TypeScript file. Everything genffi generates lives under **`GenApi`** (behavior) or
**`GenModel`** (data); anything else in the file is ignored.

```ts
// defs.ts
namespace GenApi {
  /** @singleton */
  export interface Stores {
    open: (cfg: StoreCfg) => Store;
    close: (store: Store) => void;
  }

  /** @handle */
  export interface Store {
    path: () => string;
    /** @throws */
    sync: (target: string) => Promise<string>;
  }

  export type StoreCfg = { src: string; readOnly: boolean };
}
```

Four decisions are in that file, and each one is a tag or a type rather than a convention:

- **`@singleton`** — one global instance, reachable without a handle.
- **`@handle`** — a stateful object that crosses as an opaque `int64` index. `close` is
  recognized as its destructor **structurally**: one handle parameter, returns `void`.
- **`@throws`** — the method can fail, so the C ABI gains an error out-parameter and Java gets
  an exception.
- **`Promise<string>`** — the method is asynchronous. Your Go implementation stays an ordinary
  blocking method; the generated wrapper supplies the goroutine.

Full rules: [the `GenApi` contract](api-contract.md). For data types, [`GenModel`](model-contract.md).

## 2. Configure the targets

```ts
// genffi.config.ts
import type { Config } from "genffi";

export default {
  source: "./defs.ts",
  outDir: "./gen",

  java: { api: { pkg: "com.example.blobstore.api" } },
  go: {
    module: "github.com/example/blobstore",
    mod: {}, // go.mod, written once
    api: {}, // the Go interfaces
    cgo: { init: true }, // the C wrapper, plus a scaffolded factory
    impl: { scaffold: true }, // skeletons to fill in, written once
  },
} satisfies Config;
```

A target is enabled by its key being **present** — `{}` means "on, with the defaults" — and
each writes into `gen/<key>` unless you set a `path`. This config declares no `GenModel`, so
`schema`, `ts` and `java.pkg` are simply left out; that is
[use case A5](use-cases.md#a5--api-only), and it is a complete configuration.

The two `once` flags are worth understanding before you run it, because they decide which files
become yours: [`cgo.init`](configuration.md#cgoinit--the-scaffolded-factory) scaffolds the
factory `InitLibrary` calls, and
[`impl.scaffold`](configuration.md#implscaffold--the-skeletons-written-once) writes the method
skeletons once instead of rewriting an inventory of them on every run. Both are written when
absent and never touched again. Every field: [configuration](configuration.md).

## 3. Generate

```bash
npx genffi --verbose
```

```
gen/
  go/
    go.mod                          # written once
    api/gen.go                      # the Go interfaces your core implements
    impl/impl.go                    # skeletons — yours, written once
    internal/clib/
      init.go                       # the factory — yours, written once
      main/clib.go                  # the //export'ed C ABI
      main/Makefile                 # links it as a shared library
      main/.gitignore               # the library and header it produces
  java/com/example/blobstore/api/
    Stores.java  Store.java  StoreCfg.java
    Ffi.java  FfiException.java  package-info.java
```

`--strict` is on by default, so a problem with your input stops the run here rather than
producing code from it. If it does, [validation](validation.md) has the code.

Re-run it as often as you like: files are written **only when their content changes**, and the
three `once` files are left alone even when they have diverged — reported as `EXISTS, LEFT
ALONE`, or `DRIFTED, LEFT ALONE` when the definitions have moved past them.

## 4. Implement the core

`impl/impl.go` is a compiling skeleton in which every method panics. Fill them in where they
are:

```go
func (s *Stores) Open(cfg api.StoreCfg) api.Store { return &Store{src: cfg.Src} }
func (s *Stores) Close(store api.Store)           {}

func (s *Store) Path() string { return s.src }

func (s *Store) Sync(target string) (string, error) {
	return s.src + " -> " + target, nil
}
```

Note `Sync` is an ordinary blocking method returning `(string, error)`, even though the
definitions file declared `Promise<string>`. Asynchrony and error reporting live entirely in the
generated wrapper.

Each section carries a `var _ api.Stores = (*Stores)(nil)` pin, so adding a method to `GenApi`
later stops this file compiling with the missing method named — that is how you find out, rather
than by diffing a regenerated inventory.

`internal/clib/init.go` is the other file that is yours. genffi scaffolded it pointing at
`impl.NewStores()`, which is exactly right here; change it when your constructors need arguments
or live somewhere else.

Then build the shared library, from the directory holding the wrapper:

```bash
cd gen/go/internal/clib/main
make shared          # → libblobstore.dylib, libblobstore.so, or blobstore.dll
```

The name matters: it is what `System.loadLibrary` resolves, and the Makefile produces exactly
what each platform asks for. Set it with [`go.cgo.lib`](configuration.md#go); it defaults to the
last segment of `go.module`.

## 5. Call it

The generated Java binding hides the boundary completely — no `MemorySegment` appears in any
signature a caller sees, and `InitLibrary` runs the first time `Ffi` is touched.

```java
import com.example.blobstore.api.*;

public class Main {
  public static void main(String[] args) throws Exception {
    try (Store store = Stores.open(new StoreCfg("/data", true))) {
      System.out.println(store.path());                 // /data
      System.out.println(store.sync("/tmp/out").join()); // /data -> /tmp/out
    }
  }
}
```

`@handle` became an `AutoCloseable` whose `close()` calls your destructor; `Promise<String>`
became a `CompletableFuture<String>`; `@throws` became an unchecked `FfiException`.

```bash
javac --release 22 -d classes com/example/blobstore/api/*.java Main.java

java --enable-native-access=ALL-UNNAMED \
     -Djava.library.path=../go/internal/clib/main \
     -cp classes Main
```

Java 22 is a floor rather than a preference — `java.lang.foreign` left preview there. Both flags
and the library path are also emitted, with your own values already substituted, as
`package-info.java` in the generated package. What the binding gives you for each construct:
[the Java binding](java-binding.md).

---

## Where to go next

| You want to…                                     | Read                                         |
| ------------------------------------------------ | -------------------------------------------- |
| see which shape of input fits your problem       | [use cases](use-cases.md)                    |
| generate data types too, not just a boundary     | [the `GenModel` contract](model-contract.md) |
| let the core call **you** — progress, events     | [callbacks](callbacks.md)                    |
| bind from Node instead of Java                   | [the Node binding](node-binding.md)          |
| bind from C                                      | [memory ownership](memory-ownership.md)      |
| read a complete, runnable version of all of this | [`examples/`](../../examples/README.md)      |
| know what does not work yet                      | [known limitations](known-limitations.md)    |
