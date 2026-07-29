import { describe, expect, it } from "vitest";
import { generateApi } from "../../common/api.ts";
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

const bodyOf = (fn: string) =>
  clib.match(
    new RegExp(`func ${fn}\\([^)]*\\)[^{]*\\{([\\s\\S]*?)\\n\\t\\}`),
  )?.[1];

describe("the @listener tag", () => {
  it("should be read off the interface", () => {
    expect(api.interfaces.map((i) => [i.name, i.callback])).toEqual([
      ["Events", true],
      ["Runner", false],
    ]);
  });

  it("should number every callback method by declaration index", () => {
    expect([...callbackOrdinals(api)]).toEqual([
      ["Events.onProgress", 0],
      ["Events.onBlob", 1],
      ["Events.onFrame", 2],
      ["Events.onLabels", 3],
      ["Events.onDone", 4],
    ]);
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

describe("the descriptors", () => {
  it("should describe each accessor with its global ordinal", () => {
    const upcalls = exportsOf(api).exports.filter((e) => e.upcall);

    expect(upcalls.map((e) => [e.symbol, e.upcall?.ordinal])).toEqual([
      ["Events_OnProgress_Args", 0],
      ["Events_OnBlob_Args", 1],
      ["Events_OnFrame_Args", 2],
      ["Events_OnLabels_Args", 3],
      ["Events_OnDone_Args", 4],
    ]);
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
