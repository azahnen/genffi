import { describe, expect, it } from "vitest";
import { generateApi, twoWay } from "../../common/api.ts";
import { exportsOf } from "../../common/exports.ts";
import { callbackOrdinals, generateCgoWrapper } from "../cgo.ts";
import { generateGoStubs } from "../stubs.ts";

// resolved against the repo root, which is vitest's root
const source = "src/go/__tests__/callback.fixtures.ts";
const api = generateApi(source);

const clib = generateCgoWrapper(
  "m",
  api,
  "example/internal/clib",
  "example/api",
  "example.com/mod",
  [],
  {},
).files[0].content;

const stubs = generateGoStubs(
  "m",
  api,
  "example/impl",
  "example/api",
  "example.com/mod",
  [],
  {},
).files[0].content;

// Without the recover guard every export opens with, which has its own test.
const bodyOf = (fn: string) =>
  clib
    .match(
      new RegExp(`func ${fn}\\([^)]*\\)[^{]*\\{([\\s\\S]*?)\\n\\t\\}`),
    )?.[1]
    .replace(/^\s*defer recoverExport[^\n]*/, "");

describe("the @listener tag", () => {
  it("should be read off the interface", () => {
    expect(api.interfaces.map((i) => [i.name, i.callback])).toEqual([
      ["Events", true],
      ["Runner", false],
    ]);
  });

  // One ordinal per *method*, so a two-way method's `_Args` and `_Return` share one — it
  // names what the caller is being asked, not which half of the exchange is running.
  it("should number every callback method by declaration index", () => {
    expect([...callbackOrdinals(api)]).toEqual([
      ["Events.onProgress", 0],
      ["Events.onBlob", 1],
      ["Events.onFrame", 2],
      ["Events.onLabels", 3],
      ["Events.onDone", 4],
      ["Events.confirm", 5],
      ["Events.quota", 6],
      ["Events.sign", 7],
      ["Events.lookup", 8],
    ]);
  });

  it("should read @throws off a callback method as answering back", () => {
    const events = api.interfaces.find((i) => i.name === "Events");

    expect(
      events?.functions.filter((f) => twoWay(f)).map((f) => f.name),
    ).toEqual(["confirm", "quota", "sign", "lookup"]);
  });
});

describe("the callback registry", () => {
  it("should be emitted once, with its five generic exports", () => {
    for (const symbol of [
      "Callback_Register",
      "Callback_Unregister",
      "Callback_Next",
      "Callback_Shutdown",
      "Callback_Count",
    ]) {
      expect(clib.split(`//export ${symbol}\n`)).toHaveLength(2);
    }
  });

  it("should import time, which nothing else in the wrapper reaches", () => {
    expect(clib).toContain(`import "time"`);
  });
});

describe("the proxy", () => {
  // The pin is what turns "the proxy has fallen behind the api" into a Go compile error
  // naming the method, instead of a mismatch discovered at whichever call site happens to
  // pass the listener.
  it("should be pinned to the interface it stands in for", () => {
    expect(clib).toContain("var _ api.Events = (*cbEvents)(nil)");
  });

  it("should post the arguments under the method's ordinal and return", () => {
    expect(clib).toContain(
      `func (recv *cbEvents) OnBlob(name string, payload []byte) {
	postCallback(recv.id, 1, []any{name, payload})
}`,
    );
  });

  it("should be constructed inline where a @listener parameter arrives", () => {
    expect(bodyOf("Runner_Run")).toContain(
      "runner.Run(C.GoString(label), &cbEvents{id: events})",
    );
  });
});

describe("a @listener parameter", () => {
  it("should cross as the int64 listener id", () => {
    expect(clib).toContain("func Runner_Run(label *C.char, events int64)");
    expect(clib).toContain("func Runner_Replay(events int64) C.longlong");
  });

  it("should not be declared as a C type", () => {
    expect(clib).not.toContain("C.Events");
    expect(clib).not.toContain("typedef struct Events");
  });
});

describe("the arguments accessor", () => {
  // The whole design rests on this: an argument crosses under the mapping its own type
  // already has, so every allocator here is one a *return value* of that type would use,
  // and the caller frees it with the matching freer. No envelope, no second encoding.
  it("should write a scalar as a value", () => {
    expect(bodyOf("Events_OnProgress_Args")).toContain(
      "done_arg := args[0].(int64)\n\t\t*done = C.longlong(done_arg)",
    );
  });

  it("should write a string as a C.CString", () => {
    expect(bodyOf("Events_OnBlob_Args")).toContain(
      "name_arg := args[0].(string)\n\t\t*name = C.CString(name_arg)",
    );
  });

  it("should measure a length-carrying argument rather than rely on strlen", () => {
    expect(bodyOf("Events_OnBlob_Args")).toContain(
      "payload_arg := args[1].([]byte)\n\t\t*payload = (*C.char)(C.CBytes(payload_arg))\n\t\t*payload_length = C.size_t(len(payload_arg))",
    );
  });

  it("should write a struct by value and an enum as its ordinal", () => {
    expect(bodyOf("Events_OnFrame_Args")).toContain(
      "frame_arg := args[0].(api.Frame)\n\t\t*frame = CFrame(frame_arg)",
    );
    expect(bodyOf("Events_OnFrame_Args")).toContain(
      "level_arg := args[1].(api.Level)\n\t\t*level = CLevel(level_arg)",
    );
  });

  it("should write an array through the same slice helper a return uses", () => {
    expect(bodyOf("Events_OnLabels_Args")).toContain(
      "*labels = CMapSlice(labels_arg, CElemString)",
    );
    expect(bodyOf("Events_OnLabels_Args")).toContain(
      "*labels_length = C.size_t(len(labels_arg))",
    );
  });

  // Collecting the arguments is also what releases the slot, so a method with none still
  // needs exactly one call to make — and it must not bind `args`, which would not compile.
  it("should exist for a method with no parameters, and take only the id", () => {
    expect(clib).toContain("func Events_OnDone_Args(inv int64)");
    expect(bodyOf("Events_OnDone_Args")?.trim()).toBe("takeCallback(inv)");
  });
});

describe("what a @listener interface does *not* produce", () => {
  it("should get no downcall export of its own", () => {
    expect(clib).not.toContain("//export Events_OnBlob\n");
    expect(clib).not.toContain("//export Events_OnDone\n");
  });

  it("should get no handle table and no singleton variable", () => {
    expect(clib).not.toContain("events_handles");
    expect(clib).not.toContain("var events api.Events");
  });

  // The wrapper's proxy is what implements it. A stub would be a type that compiles, pins
  // the interface, and panics the first time the implementation calls the listener.
  it("should get no implementation stub", () => {
    expect(stubs).toContain("type Runner struct");
    expect(stubs).not.toContain("type Events struct");
  });
});

/**
 * A callback that answers back. `@throws` is the whole of the opt-in — CB001 requires it of
 * anything carrying a value — and what it buys is a blocking post: the goroutine that called
 * the listener parks until the caller's `_Return` arrives.
 *
 * The mirror of the accessor above, and the direction is the whole difference. An argument goes
 * *out* under the mapping a return value has and becomes the caller's to free; an answer comes
 * *in* under the mapping a parameter has and stays the caller's. So every converter here is
 * one a downcall parameter already goes through.
 */
describe("a two-way callback", () => {
  it("should park the emitting goroutine and unpack what came back", () => {
    expect(clib)
      .toContain(`func (recv *cbEvents) Quota(bytes int64) (int32, error){
	answer, delivered := postCallbackAnswer(recv.id, 6, []any{bytes})
	if !delivered {
		var zero int32
		return zero, fmt.Errorf("callback %s was not delivered: the listener is closed, or the callback queue has been shut down", "Quota")
	}
	value, _ := answer.value.(int32)
	return value, answer.err
}`);
  });

  // The `!delivered` arm is what `@throws` is for: a round trip that never happened has no
  // value to report, so the error is the only honest answer and there is nowhere else to put
  // it. `var zero T` rather than a literal, because no one literal fits every return type.
  it("should report an undelivered round trip as the error the tag asked for", () => {
    expect(clib).toContain("var zero []byte");
    expect(clib).toContain("var zero string");
  });

  // No value, so no `zero` and no assertion — the error leg alone, which is the shape that
  // would break a body built by always declaring a value.
  it("should carry an error and nothing else when the method returns void", () => {
    expect(clib).toContain(`func (recv *cbEvents) Confirm(subject string) error{
	answer, delivered := postCallbackAnswer(recv.id, 5, []any{subject})
	if !delivered {
		return fmt.Errorf("callback %s was not delivered: the listener is closed, or the callback queue has been shut down", "Confirm")
	}
	return answer.err
}`);
  });

  it("should take a scalar answer by value, as a parameter would", () => {
    expect(bodyOf("Events_Quota_Return")?.trim()).toBe(
      "returnCallback(inv, callbackAnswer{value: int32(value), err: goError(err)})",
    );
  });

  // Length-carrying inbound: `value_length` by value, not the `*C.size_t` the *outbound*
  // accessor writes through. NUL bytes survive for the same reason they do going out.
  it("should take a length-carrying answer with its length beside it", () => {
    expect(clib).toContain(
      "func Events_Sign_Return(inv int64, value *C.char, value_length C.size_t, err *C.char)",
    );
    expect(bodyOf("Events_Sign_Return")?.trim()).toBe(
      "returnCallback(inv, callbackAnswer{value: C.GoBytes(unsafe.Pointer(value), C.int(value_length)), err: goError(err)})",
    );
  });

  it("should keep @optional and @throws as separate legs", () => {
    expect(clib).toContain(
      "func Events_Lookup_Return(inv int64, value *C.char, ok C.short, err *C.char)",
    );
    expect(bodyOf("Events_Lookup_Return")).toContain("ok: ok == 1");
    expect(clib).toContain(
      "func (recv *cbEvents) Lookup(key string) (string, bool, error)",
    );
  });

  // NULL is success, and `C.GoString` copies — so the string stays the caller's to free,
  // exactly as a downcall parameter's does.
  it("should read the error leg as a borrowed string", () => {
    expect(clib).toContain(`func goError(err *C.char) error {
	if err == nil {
		return nil
	}

	return errors.New(C.GoString(err))
}`);
    expect(clib).toContain(`import "errors"`);
  });

  // An invocation is not over when its arguments have been collected: the goroutine is still
  // parked, so `Callback_Unregister`'s drain wait has to cover the answer too.
  it("should hold the slot open until the answer arrives", () => {
    expect(clib).toContain(`	if slot.answer != nil {
		return slot
	}`);
  });
});

describe("what a fire-and-forget-only api does *not* get", () => {
  // The same fixture with every answer taken back off it, so the *only* difference between
  // this wrapper and the one above is whether anything asks a question. Derived rather than
  // written as a second fixture, because a second fixture could drift into differing in some
  // other way and still pass.
  const plain = (() => {
    const api = generateApi(source);

    for (const i of api.interfaces.filter((i) => i.callback)) {
      for (const f of i.functions) {
        f.throws = false;
        f.returnOptional = false;
        f.returnType = "void";
      }
    }

    return generateCgoWrapper(
      "m",
      api,
      "example/internal/clib",
      "example/api",
      "example.com/mod",
      [],
      {},
    ).files[0].content;
  })();

  // The point of emitting the answer machinery conditionally: a definitions file that asks no
  // questions produces exactly the text it produced before answers existed.
  it("should emit none of the answer machinery", () => {
    for (const symbol of [
      "callbackAnswer",
      "postCallbackAnswer",
      "returnCallback",
      "enqueueCallback",
      "goError",
      "_Return",
    ]) {
      expect(plain).not.toContain(symbol);
    }
  });

  // `takeCallback` is the one shared function the two shapes both go through, so it is where
  // a conditional splice would be most likely to leak.
  it("should keep takeCallback free of the answer branch", () => {
    expect(plain).not.toContain("slot.answer");
    expect(plain).toContain("args := takeCallback(inv).args");
  });
});

describe("the descriptors", () => {
  // Both halves of a two-way method carry the same ordinal and are told apart by `phase`,
  // which is what stops the Java binding emitting two `switch` cases with one label.
  it("should describe each accessor with its global ordinal", () => {
    const upcalls = exportsOf(api).exports.filter((e) => e.upcall);

    expect(
      upcalls.map((e) => [e.symbol, e.upcall?.ordinal, e.upcall?.phase]),
    ).toEqual([
      ["Events_OnProgress_Args", 0, "args"],
      ["Events_OnBlob_Args", 1, "args"],
      ["Events_OnFrame_Args", 2, "args"],
      ["Events_OnLabels_Args", 3, "args"],
      ["Events_OnDone_Args", 4, "args"],
      ["Events_Confirm_Args", 5, "args"],
      ["Events_Confirm_Return", 5, "return"],
      ["Events_Quota_Args", 6, "args"],
      ["Events_Quota_Return", 6, "return"],
      ["Events_Sign_Args", 7, "args"],
      ["Events_Sign_Return", 7, "return"],
      ["Events_Lookup_Args", 8, "args"],
      ["Events_Lookup_Return", 8, "return"],
    ]);
  });

  it("should carry the answer's legs in the order _Return declares them", () => {
    const lookup = exportsOf(api).exports.find(
      (e) => e.symbol === "Events_Lookup_Return",
    );

    expect(lookup?.params.map((p) => p.kind)).toEqual([
      "inv",
      "value",
      "rok",
      "rerr",
    ]);
    expect(lookup?.returns).toEqual({ kind: "void" });
  });

  it("should carry the invocation id and one out-parameter per argument", () => {
    const blob = exportsOf(api).exports.find(
      (e) => e.symbol === "Events_OnBlob_Args",
    );

    expect(blob?.params.map((p) => p.kind)).toEqual(["inv", "out", "out"]);
    expect(blob?.returns).toEqual({ kind: "void" });
  });
});

describe("the whole wrapper", () => {
  it("should match the snapshot", () => {
    expect(clib).toMatchSnapshot();
  });
});
