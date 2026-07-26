//import { equal, deepEqual } from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { fixtures } from "../../__tests__/fixtures.ts";
import type {
  ApiType,
  InterfaceType,
  StructType,
  VarType,
} from "../../common/api.ts";
import {
  enumMapper,
  enumToC,
  funcToGo,
  generateCgoWrapper,
  intfaceToGetter,
  intfaceToHandles,
  intfaceToInit,
  intfaceToVar,
  propFromC,
  propFromGo,
  propFromGoPointer,
  propToC,
  structMapper,
  structToC,
  typeToCgo,
  valueToCgoParam,
  valueToCgoReturn,
  valueToGo,
} from "../cgo.ts";

describe("generateCgoWrapper2", () => {
  for (const fixture of fixtures) {
    it(fixture.name, () => {
      const result = generateCgoWrapper(
        fixture.name,
        fixture.api,
        "test",
        "api",
        "foo",
        [],
      );

      expect(result).toMatchSnapshot();
    });
  }
});

const mockApi: ApiType = {
  interfaces: [
    {
      name: "TestInterface",
      handle: true,
      fold: false,
      singleton: false,
      functions: [
        {
          name: "TestFunction",
          params: [{ name: "param1", type: "string" }],
          returnType: "void",
          returnOptional: false,
          throws: false,
          async: false,
        },
      ],
    },
  ],
  enums: [],
  structs: [],
};

describe("generateCgoWrapper", () => {
  it("should generate a valid Result object", () => {
    const result = generateCgoWrapper(
      "TestName",
      mockApi,
      "testPkg",
      "testPkgApi",
      "testModule",
      ["dataNs1", "dataNs2"],
      { prefix1: "prefixValue1" },
    );

    expect(result.name).toEqual("TestName");
    expect(result.files.map((f) => f.path)).toEqual([
      "testPkg/main/clib.go",
      // The wrapper is only source until something links it; the Makefile is the one
      // command that turns it into the shared library a foreign caller loads.
      "testPkg/main/Makefile",
    ]);
  });

  it("should name the library after the module when none is configured", () => {
    const files = generateCgoWrapper(
      "TestName",
      mockApi,
      "testPkg",
      "testPkgApi",
      "github.com/example/blobstore",
      [],
      {},
    ).files;

    expect(files[1].content).toContain("LIB ?= blobstore");
  });

  it("should use the configured library name", () => {
    const files = generateCgoWrapper(
      "TestName",
      mockApi,
      "testPkg",
      "testPkgApi",
      "github.com/example/blobstore",
      [],
      {},
      "custom",
    ).files;

    expect(files[1].content).toContain("LIB ?= custom");
  });
});

describe("intfaceToVar", () => {
  it("should generate a valid variable declaration", () => {
    const intface: InterfaceType = {
      name: "TestInterface",
      handle: false,
      fold: false,
      singleton: true,
      functions: [],
    };
    const result = intfaceToVar(intface);
    expect(result).toEqual("var testInterface api.TestInterface");
  });
});

describe("intfaceToGetter", () => {
  it("should generate a valid getter function", () => {
    const intface: InterfaceType = {
      name: "TestInterface",
      handle: false,
      fold: false,
      singleton: true,
      functions: [],
    };
    const result = intfaceToGetter(intface);
    expect(result).toEqual("TestInterface() api.TestInterface");
  });
});

describe("intfaceToInit", () => {
  it("should generate a valid init function", () => {
    const intface: InterfaceType = {
      name: "TestInterface",
      handle: false,
      fold: false,
      singleton: true,
      functions: [],
    };
    const result = intfaceToInit(intface);
    expect(result).toEqual("testInterface = init.TestInterface()");
  });
});

describe("intfaceToHandles", () => {
  it("should generate a valid handles declaration", () => {
    const intface: InterfaceType = {
      name: "TestInterface",
      handle: true,
      fold: false,
      singleton: false,
      functions: [],
    };
    const result = intfaceToHandles(intface);

    expect(result).toContain("var testInterface_handles []api.TestInterface");

    // The table is never reached directly: an append that outgrows the backing array
    // rewrites the slice header, so every access holds `handles_mu`.
    expect(result).toContain(
      "func getTestInterfaceHandle(handle int64) api.TestInterface {",
    );
    expect(result).toContain(
      "func addTestInterfaceHandle(value api.TestInterface) int64 {",
    );
    expect(result).toContain("func clearTestInterfaceHandle(handle int64) {");
    expect(result).toContain("handles_mu.RLock()");
  });
});

describe("structMapper", () => {
  it("should generate valid Go and C struct mappings", () => {
    const struct: StructType = {
      name: "TestStruct",
      properties: [
        { name: "prop1", type: "string", enum: false },
        { name: "prop2", type: "number", enum: false },
      ],
    };
    const result = structMapper(struct);
    expect(
      result.includes("func GoTestStruct(fromC *C.TestStruct) api.TestStruct"),
    ).toEqual(true);
    expect(
      result.includes("func CTestStruct(fromGo api.TestStruct) C.TestStruct"),
    ).toEqual(true);
  });
});

describe("enumMapper", () => {
  it("should generate valid Go and C enum mappings", () => {
    const enumType: StructType = {
      name: "TestEnum",
      properties: [
        { name: "Value1", type: "number", enum: true },
        { name: "Value2", type: "number", enum: true },
      ],
    };
    const result = enumMapper(enumType);
    expect(
      result.includes("func GoTestEnum(fromC *C.TestEnum) api.TestEnum"),
    ).toEqual(true);
    expect(
      result.includes("func CTestEnum(fromGo api.TestEnum) C.TestEnum"),
    ).toEqual(true);
  });
});

describe("propFromC", () => {
  it("should generate a valid property from C", () => {
    const prop: VarType = { name: "prop1", type: "string", enum: false };
    const result = propFromC(prop);
    expect(result).toEqual("Prop1: C.GoString(fromC.prop1)");
  });
});

describe("propFromGo", () => {
  it("should generate a valid property from Go", () => {
    const prop: VarType = { name: "prop1", type: "string", enum: false };
    const result = propFromGo(prop);
    expect(result).toEqual("prop1: C.CString(fromGo.Prop1)");
  });
});

describe("propFromGoPointer", () => {
  it("should generate a valid property from Go with pointer", () => {
    const prop: VarType = { name: "prop1", type: "string", enum: false };
    const result = propFromGoPointer(prop);
    expect(result).toEqual("prop1: C.CString(fromGo.Prop1)");
  });
});

describe("structToC", () => {
  it("should generate a valid C struct", () => {
    const struct: StructType = {
      name: "TestStruct",
      properties: [
        { name: "prop1", type: "string", enum: false },
        { name: "prop2", type: "number", enum: false },
      ],
    };
    const result = structToC(struct);
    expect(result.includes("typedef struct TestStruct")).toEqual(true);
    expect(result.includes("char* prop1;")).toEqual(true);
    expect(result.includes("double prop2;")).toEqual(true);
  });
});

describe("enumToC", () => {
  it("should generate a valid C enum", () => {
    const enumType: StructType = {
      name: "TestEnum",
      properties: [
        { name: "Value1", type: "number", enum: true },
        { name: "Value2", type: "number", enum: true },
      ],
    };
    const result = enumToC(enumType);
    expect(result.includes("typedef enum TestEnum")).toEqual(true);
    expect(result.includes("Value1,")).toEqual(true);
    expect(result.includes("Value2")).toEqual(true);
  });
});

describe("propToC", () => {
  it("should generate a valid C property", () => {
    const prop: VarType = { name: "prop1", type: "string", enum: false };
    const result = propToC(prop);
    expect(result).toEqual("char* prop1");
  });
});

describe("funcToGo", () => {
  it("should generate a valid Go function", () => {
    const intface: InterfaceType = {
      name: "TestInterface",
      handle: false,
      fold: false,
      singleton: false,
      functions: [
        {
          name: "TestFunction",
          params: [{ name: "param1", type: "string" }],
          returnType: "void",
          returnOptional: false,
          throws: false,
          async: false,
        },
      ],
    };
    const special = { handle: [], fold: [], folded: {} };
    const result = funcToGo(intface, intface.functions[0], special);
    expect(
      result.includes("func TestInterface_TestFunction(param1 *C.char)"),
    ).toEqual(true);
  });
});

describe("paramToGo", () => {
  it("should generate a valid Go parameter", () => {
    const result = valueToGo("string", "param1");
    expect(result).toEqual("C.GoString(param1)");
  });
});

describe("paramToC", () => {
  it("should generate a valid C parameter", () => {
    const result = valueToCgoParam("string", "param1");
    expect(result).toEqual("C.CString(param1)");
  });
});

describe("returnToC", () => {
  it("should generate a valid C return statement", () => {
    const result = valueToCgoReturn("string", "result");
    expect(result).toEqual("return C.CString(result)");
  });

  it("should generate a valid C return statement for an array", () => {
    const result = valueToCgoReturn("StoreSource[]", "result");
    expect(result).toEqual("return CMapSlice(result, CStoreSource)");
  });
});

describe("typeToCgo", () => {
  it("should generate a valid Cgo type", () => {
    const result = typeToCgo("string");
    expect(result).toEqual("*C.char");
  });
});

describe("intfaceToVar", () => {
  it("should generate a valid variable declaration", () => {
    const intface: InterfaceType = {
      name: "TestInterface",
      handle: false,
      fold: false,
      singleton: true,
      functions: [],
    };
    const result = intfaceToVar(intface);
    expect(result).toEqual("var testInterface api.TestInterface");
  });
});

describe("intfaceToGetter", () => {
  it("should generate a valid getter function", () => {
    const intface: InterfaceType = {
      name: "TestInterface",
      handle: false,
      fold: false,
      singleton: true,
      functions: [],
    };
    const result = intfaceToGetter(intface);
    expect(result).toEqual("TestInterface() api.TestInterface");
  });
});

describe("intfaceToInit", () => {
  it("should generate a valid init function", () => {
    const intface: InterfaceType = {
      name: "TestInterface",
      handle: false,
      fold: false,
      singleton: true,
      functions: [],
    };
    const result = intfaceToInit(intface);
    expect(result).toEqual("testInterface = init.TestInterface()");
  });
});

describe("intfaceToHandles", () => {
  it("should generate a valid handles declaration", () => {
    const intface: InterfaceType = {
      name: "TestInterface",
      handle: true,
      fold: false,
      singleton: false,
      functions: [],
    };
    const result = intfaceToHandles(intface);

    expect(result).toContain("var testInterface_handles []api.TestInterface");

    // The table is never reached directly: an append that outgrows the backing array
    // rewrites the slice header, so every access holds `handles_mu`.
    expect(result).toContain(
      "func getTestInterfaceHandle(handle int64) api.TestInterface {",
    );
    expect(result).toContain(
      "func addTestInterfaceHandle(value api.TestInterface) int64 {",
    );
    expect(result).toContain("func clearTestInterfaceHandle(handle int64) {");
    expect(result).toContain("handles_mu.RLock()");
  });
});
