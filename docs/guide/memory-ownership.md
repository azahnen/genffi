# FFI memory ownership

The only document here aimed at the _other_ side of the boundary — whoever writes the
C, Java or Node binding that calls the generated shared library.

Get this wrong and you leak on every call, or free something Go still owns. Nothing in
the generated headers says which, so this is the contract.

> **For Java and Node, genffi now writes that binding for you.** Configure
> [`java.api`](configuration.md#javaapi--the-ffm-binding) or
> [`ts.api`](configuration.md#tsapi--the-node-binding) and none of the rules below are yours
> to apply — see [the Java binding](java-binding.md) and [the Node binding](node-binding.md).
> Read on if you are binding from C, or from Java or Node by hand.

---

## The rule

**Everything the library hands you across the boundary is yours to free.**

Go's garbage collector cannot see into C memory, so every value returned from an
`//export`ed function — and every pointer inside a returned struct — is allocated with
`C.CString`, `C.CBytes` or `C.malloc` and is never released by the library. Nothing
reclaims it if you do not.

The converse also holds: **everything you pass in stays yours.** The library copies
what it needs during the call and retains nothing, so you may free your arguments as
soon as the call returns.

Both halves survive [callbacks](callbacks.md) unchanged. A callback argument crosses under the
mapping its own type already has, allocated by the same converter a **return value** of that
type would use — so a `string` argument is a `C.CString` you free with `FreeString`, and a
struct argument is one you free with its `Free<Struct>`. The only difference is where it
arrives: through the `<Iface>_<Method>_Args` accessor rather than as a return. Everything in
the table below applies verbatim. (For Java and Node, the generated binding does all of it.)

Both halves survive [async](api-contract.md#7-async-methods) unchanged too. `_Start` marshals
every argument before handing the work to a goroutine, so "copies what it needs during the
call" is still literally true of it and you may free your arguments the moment it returns. The
value comes out of `_Await`, which owns it exactly as a synchronous return does.

---

## What to call, by shape

| You received                            | Free it with                                                                                                 |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `*C.char` from a `string` return        | `FreeString(p)`                                                                                              |
| `*C.char` from a `Uint8Array` return    | `FreeBytes(p)`                                                                                               |
| the backing storage of a returned array | `FreeArray(p)`, after its elements — see below                                                               |
| a struct — `C.StoreCfg`, …              | the generated `Free<Struct>(&value)`                                                                         |
| an array inside a struct                | the owning struct's `Free<Struct>`, which frees the elements and then the array                              |
| an array _returned_ — any element       | free each element, then `free()` the array itself — see below                                                |
| `bool`, `number`, `bigint`, an enum     | nothing — they are values, not pointers                                                                      |
| an `int64` handle                       | nothing to free; call the interface's [closer](api-contract.md#the-closer) when you are done with the object |

`Free*(NULL)` is a no-op, per C's `free`.

A `Free<Struct>` is generated per struct and is **recursive** — it walks the fields that
own memory and leaves the rest alone. A struct with no pointer fields still gets a
`Free*` function, and it does nothing; call it anyway, so your code keeps working if a
string field is added later.

For a struct with an array field, such as `StoreCfg` in [`examples/model.ts`](../../examples/model.ts)
(`sources: StoreSource[]`), the freer has this shape. The `StoreCfg` in the committed fold
example holds only `root`, so its freer is shorter.

```go
//export FreeStoreCfg
func FreeStoreCfg(fromC *C.StoreCfg) {
  for _, e := range unsafe.Slice(fromC.sources, int(fromC.sources_length)) {
    FreeStoreSource(&e)
  }
  C.free(unsafe.Pointer(fromC.sources))
}
```

Every freer genffi generates is in the committed
[`examples/gen-fold/…/clib.go`](../../examples/gen-fold/example/internal/clib/main/clib.go),
if you would rather read the real thing.

### A returned array

An array that is a struct _field_ is freed by that struct's `Free<Struct>`. An array
that is a **return value** has no generated freer, because there is no struct to hang
one off — so you release it yourself, in two steps. It is a single `malloc` for the
backing storage plus one allocation per element:

```c
size_t len = 0;
char** names = Registry_Names(&len);
for (size_t i = 0; i < len; i++) {
  FreeString(names[i]);       // a struct element: Free<Struct>(&items[i])
}
FreeArray((char*) names);     // the backing array, one malloc
```

`FreeArray` is `C.free` like the other two, and takes `char*` only because every pointer
converts to one. It exists under its own name because a returned array has no
`Free<Struct>` to hang this off, and reaching for `FreeString` on a `char**` reads like a
mistake even when it is not.

Elements that are values rather than pointers — `double`, `long long`, `short`, an
enum — own nothing, so only the `free(array)` applies.

---

## Out-parameters

Out-parameters are **your** storage, which you allocate (typically on the stack) and
pass a pointer to. They appear in a fixed order after the declared parameters: `clen`,
then `cok`, then `cerr`.

| Parameter        | Who owns it                                                       | What you must do                                                                                                                                |
| ---------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `clen *C.size_t` | you                                                               | Read it to size the returned buffer. **Do not `strlen`** — the payload may contain null bytes; that is the whole point of the length companion. |
| `cok *C.short`   | you                                                               | Read it after the call: `1` if the optional value is present, `0` if it is absent. Both branches are written, so it needs no initialization.    |
| `cerr **C.char`  | you own the pointer; the **string it points at is yours to free** | After the call, if it is non-NULL the call failed: read the message, then `FreeString` it.                                                      |

An inbound length-carrying parameter takes its own `<name>_length C.size_t` immediately
after it. That one is a plain value.

For an async method the out-parameters sit on `_Await`, not on `_Start` — none of them has
an answer yet when `_Start` returns — and they are read on whichever thread does the
awaiting. Allocate them there.

---

## Handles

A `@handle` object crosses as an `int64` index into a table the library owns.

- The table entry keeps the Go object alive. Nothing else does.
- Call the interface's [closer](api-contract.md#the-closer) to release it. The slot is
  set to `nil`.
- **Indices are never recycled** and the table never shrinks. An index stays valid for
  the life of the process, so you cannot be handed a stale index that now means
  something else.
- Calling any method with a closed index dereferences `nil`. The export recovers the
  panic, prints the stack to stderr and returns a zero value; the Java and Node bindings
  throw before the call is made. Treat a closed handle as poisoned.

---

## Initialization

Call `InitLibrary()` once, before anything else. It constructs every `@singleton` by
calling `clib.NewInit()`, the one function
[you own rather than genffi](api-contract.md#singleton) — scaffolded for you, once, with
`go.cgo.init`. Any other export called first dereferences a nil interface.

---

## Not safe yet

**`Uint8Array[]` cannot cross.** Every array carries one length for the whole array,
which is enough for elements that are fixed-width or NUL-terminated. `Uint8Array`
elements are neither — each needs its own extent, and the C shape has nowhere to put it.
Reported as **API011** rather than emitted. Arrays of every other type, basic and custom
alike, are marshaled element by element, and are compiled and run by the test suite.

See [known-limitations](known-limitations.md).

---

## A worked call

```c
#include "libblobstore.h"

InitLibrary();

StoreCfg cfg = { /* … */ };
long long store = Stores_Open(cfg);

// a plain string return: yours to free
char *path = BlobReader_Path(store, "/data");
puts(path);
FreeString(path);

// optional + length-carrying: read ok and clen, free the buffer
size_t len = 0;
short  ok;                            // written on both branches
char  *blob = ReadOnlyBlob_Get(store, "/data", "a.bin", &len, &ok);
if (ok) {
    fwrite(blob, 1, len, stdout);     // len, never strlen
    FreeBytes(blob);
}

// fallible: a non-NULL cerr is an error, and the message is yours
char *err = NULL;
char *synced = BlobReader_SyncBlobsToFs(store, "/data", "/tmp/out", &err);
if (err) {
    fprintf(stderr, "%s\n", err);
    FreeString(err);
} else {
    FreeString(synced);
}

// a struct return (`Store.config` in examples/model.ts): the recursive freer
StoreCfg current = Store_Config(store);
FreeStoreCfg(&current);

Stores_Close(store);
```
