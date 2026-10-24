import { describe, expect, it } from "vitest";
import { generateApi, modelsOf } from "../../common/api.ts";
import { typeToC } from "../../common/c.ts";
import { needsLength } from "../../common/lang.ts";
import { validateApi } from "../../common/validate.ts";
import { generateJsonSchema } from "../../json-schema/index.ts";
import { generateGoApi } from "../api.ts";
import { generateCgoWrapper } from "../cgo.ts";
import { generateGoStubs } from "../stubs.ts";

// resolved against the repo root, which is vitest's root
const source = "src/go/__tests__/model-type.fixtures.ts";
const api = generateApi(source);
const schema = generateJsonSchema("schema", source);

const model = { module: "example.com/mod", pkg: "example/model" };

const goApi = generateGoApi("m", api, "example/api", [], {}, model).files[0]
  .content;
const clib = generateCgoWrapper(
  "m",
  api,
  "example/internal/clib",
  "example/api",
  model.module,
  [],
  {},
  undefined,
  undefined,
  undefined,
  model.pkg,
).files[0].content;
const stubs = generateGoStubs(
  "m",
  api,
  "example/impl",
  "example/api",
  model.module,
  [],
  {},
  false,
  model.pkg,
).files[0].content;

const bodyOf = (fn: string) =>
  clib.match(
    new RegExp(`func ${fn}\\([^)]*\\)[^{]*\\{([\\s\\S]*?)\\n\\t\\}`),
  )?.[1];

const signatureOf = (fn: string) =>
  clib.match(new RegExp(`func ${fn}\\(([^)]*)\\) ([^\\s{]*)`));

// The whole feature rests on this. `tc.typeToString` prints a namespaced alias under its
// short name, so a parameter typed `GenModel.Command.Base` prints as `Base` — which is
// indistinguishable from a `GenApi` struct of that name, and would be marshaled as a C
// struct that does not exist. The extractor reads the fully-qualified name instead.
describe("GenModel types in the extracted api", () => {
  it("should record the fully-qualified name in every position", () => {
    const handler = api.interfaces[0];

    expect(handler.functions.map((f) => [f.name, f.returnType])).toEqual([
      ["execute", "GenModel.Command.Base"],
      ["configure", "void"],
      ["apply", "GenModel.Config.Settings"],
      ["peek", "GenModel.Config.Settings"],
      ["describe", "string"],
      ["classify", "Outcome"],
      ["receipt", "Receipt"],
      ["weigh", "bigint"],
      ["open", "Session"],
      ["close", "void"],
      ["observe", "void"],
    ]);
    expect(handler.functions[0].params).toEqual([
      { name: "command", type: "GenModel.Command.Base", enum: false },
    ]);
  });

  // `Promise<T>` is a reference named `Promise`, so the model name lives on its argument
  // and reading the promise itself would only ever see `Promise`.
  it("should read through a Promise", () => {
    const submit = api.interfaces[1].functions[0];

    expect(submit.async).toBe(true);
    expect(submit.returnType).toBe("GenModel.Command.Base");
  });

  it("should collect the distinct model types the api names", () => {
    expect(modelsOf(api)).toEqual([
      {
        ns: "Command",
        name: "Base",
        type: "GenModel.Command.Base",
      },
      {
        ns: "Config",
        name: "Settings",
        type: "GenModel.Config.Settings",
      },
    ]);
    expect(api.models).toEqual(modelsOf(api));
  });

  it("should accept the fixture with a model and both Go targets configured", () => {
    expect(
      validateApi(
        api,
        {
          source,
          go: { module: "m", api: {}, model: {} },
        },
        schema.obj,
      ),
    ).toEqual([]);
  });
});

// A model type has no C declaration of its own: it crosses as its JSON encoding, which is
// the `Uint8Array` shape — `char*` plus a `size_t` — and never as a `typedef struct`.
describe("the C shape of a GenModel type", () => {
  it("should cross as bytes plus a length", () => {
    expect(typeToC("GenModel.Command.Base")).toBe("char*");
    expect(needsLength("GenModel.Command.Base")).toBe(true);
  });

  it("should declare nothing for it in the header", () => {
    expect(clib).not.toMatch(/typedef struct (Base|Settings)/);
    expect(clib).not.toMatch(/GenModel/);
  });

  it("should give the parameter its length companion", () => {
    expect(signatureOf("Handler_Execute")?.[1]).toBe(
      "command *C.char, command_length C.size_t, clen *C.size_t",
    );
  });
});

// The Go side is typed: the api takes and returns the model package's type, and only the
// wrapper knows it crossed as JSON.
describe("the Go signatures", () => {
  it("should name the model type in the api interface", () => {
    expect(goApi).toMatch(/Execute\(command model\.Base\) model\.Base/);
    expect(goApi).toMatch(/Configure\(settings model\.Settings\)/);
  });

  it("should import the model package under a fixed alias", () => {
    expect(goApi).toContain(`import model "${model.module}/${model.pkg}"`);
    expect(stubs).toContain(`import model "${model.module}/${model.pkg}"`);
    expect(clib).toContain(`import model "${model.module}/${model.pkg}"`);
  });

  it("should give the stubs the api's own signatures", () => {
    expect(stubs).toMatch(
      /func \(s \*Handler\) Execute\(command model\.Base\)/,
    );
  });
});

// A JSON decode yields a value *and* an error, so it cannot be inlined into the argument
// list the way `C.GoString(x)` is. The wrapper binds it to a local ahead of the call.
describe("the decode prologue", () => {
  it("should decode into a local named after the parameter", () => {
    expect(bodyOf("Handler_Execute")).toContain(
      "command_value, command_err := model.UnmarshalBase(C.GoBytes(unsafe.Pointer(command), C.int(command_length)))",
    );
    expect(bodyOf("Handler_Execute")).toContain(
      "handler.Execute(command_value)",
    );
  });

  // The policy an unknown handle and a twice-awaited future already get: bytes that are
  // not the declared type are a boundary violation, and calling the method with a zero
  // value would be worse than stopping.
  it("should panic when the method cannot report an error", () => {
    expect(bodyOf("Handler_Execute")).toMatch(
      /if command_err != nil \{ panic\(/,
    );
  });

  it("should write cerr and return early when the method is @throws", () => {
    const body = bodyOf("Handler_Apply");

    expect(body).toContain("*cerr = C.CString(command_err.Error())");
    expect(body).toContain("return zero");
  });

  // No one literal fits every return type — `nil` for a pointer, `0` for a scalar or an
  // enum, `C.X{}` for a struct by value — so the value is declared rather than written.
  // `var zero T` is all three, and needs to know which it is.
  it.each([
    ["Handler_Classify", "var zero C.Outcome"],
    ["Handler_Receipt", "var zero C.Receipt"],
    ["Handler_Weigh", "var zero C.longlong"],
    ["Handler_Apply", "var zero *C.char"],
  ])("should declare the zero value %s returns", (fn, declaration) => {
    expect(bodyOf(fn)).toContain(declaration);
  });

  // `_Start` has no `cerr` — it belongs to the `_Await` that has not been called yet — so
  // the failure is handed over as a future that is already done, and the caller reads it
  // where it reads every other error from that call.
  it("should hand an async decode failure over as a failed future", () => {
    const body = bodyOf("Session_Submit_Start");

    expect(body).toContain("fut.err = command_err");
    // Through readyFuture like any other completion, so a caller draining Ffi_WaitAny is
    // told about the failure rather than waiting for an operation that never started.
    expect(body).toContain("readyFuture(fut)");
    expect(body).toContain("return future");
  });

  // The chain is replayed inside every export below the fold, so its parameters' decodes
  // have to be replayed with it — the navigation expression names the locals they bind.
  it("should replay a fold producer's decode with the chain", () => {
    const body = bodyOf("Scope_Resolve");

    expect(body).toContain(
      "scopeSettings_value, scopeSettings_err := model.UnmarshalSettings(",
    );
    expect(body).toMatch(
      /folded := getSessionHandle\(handle\)\.Scope\(scopeSettings_value\)/,
    );
    expect(body?.indexOf("scopeSettings_value,") ?? -1).toBeLessThan(
      body?.indexOf("folded :=") ?? 0,
    );
  });
});

// `*clen` measures the encoding, not the Go value it came from — `len()` does not apply to
// a struct or an interface — so the marshal has to happen before it.
describe("the encode on the way out", () => {
  it("should marshal before measuring", () => {
    const body = bodyOf("Handler_Execute");

    expect(body).toContain("result := model.MarshalBase(handler.Execute(");
    expect(body).toContain("*clen = C.size_t(len(result))");
    expect(body).toContain("return (*C.char)(C.CBytes(result))");
  });

  // The `@throws` shape takes the call apart first, so the encoding needs a second local
  // rather than wrapping the call expression.
  it("should marshal the destructured result of a @throws call", () => {
    const body = bodyOf("Handler_Apply");

    expect(body).toContain("result, err := handler.Apply(command_value)");
    expect(body).toContain("result_json := model.MarshalSettings(result)");
    expect(body).toContain("*clen = C.size_t(len(result_json))");
  });

  it("should restate the model type when reading an async result", () => {
    expect(bodyOf("Session_Submit_Await")).toContain(
      "result, _ := fut.result.(model.Base)",
    );
  });
});

describe("a model type as a callback argument", () => {
  // The caller collects a posted invocation later, from another thread, while the
  // implementation may still be writing to the record's maps — encoding then would race it.
  it("should be encoded when posted, on the emitting goroutine", () => {
    expect(clib).toContain(
      "postCallback(recv.id, 0, []any{model.MarshalSettings(settings)})",
    );
  });

  it("should be handed to the caller as the bytes already encoded", () => {
    expect(clib).toContain("settings_arg := args[0].([]byte)");
    expect(clib).not.toContain("args[0].(model.Settings)");
  });
});
