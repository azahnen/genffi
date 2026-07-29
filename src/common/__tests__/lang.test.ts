import { describe, expect, it } from "vitest";
import type { FunctionType, InterfaceType, Type } from "../api.ts";
import {
  type BridgeMapping,
  bridgeToLang,
  foldOrder,
  type Special,
  type TypeMapper,
  typeToLang,
  type ValueMapper,
  valueToLang,
} from "../lang.ts";

// Mock data for testing
const typeMapper: TypeMapper = {
  boolean: "bool",
  number: "int",
  bigint: "long",
  int: "i32",
  string: "str",
  Uint8Array: "byte[]",
  void: "void",
  toArray: (type: string) => `${type}[]`,
};

const valueMapper: ValueMapper = {
  boolean: (value) => `bool(${value})`,
  number: (value) => `int(${value})`,
  bigint: (value) => `long(${value})`,
  int: (value) => `i32(${value})`,
  string: (value) => `str(${value})`,
  Uint8Array: (value) => `byte[](${value})`,
  void: () => "",
  toArray: (type: string, value: string) => `${type}[](${value})`,
  toCustom: (type: string, value: string) => `${type}(${value})`,
};

const special: Special = {
  handle: ["HandleType"],
  fold: ["FoldType"],
  callback: [],
  folded: {
    FoldType: {
      producer: "ProducerType",
      params: ["param1", "param2"],
      pre: [],
      returnType: "FoldedReturnType",
    },
  },
};

const bridge: BridgeMapping = {
  handle: "handle",
  future: "future",
  futureReturn: "futureReturn",
  asyncStart: (i, f, recv, paramsIn) => [
    `start_${i.name}_${f.name}_${recv}_${paramsIn.join("_")}`,
  ],
  asyncAwait: (f, returnsHandle) => [`await_${f.name}_${returnsHandle}`],
  closer: "closer",
  paramIn: (param) => `in_${param.type}`,
  paramOut: (param) => `out_${param.type}`,
  handles: (type) => `handles_${type}`,
  handleValue: (type) => `handleValue_${type}`,
  typeToName: (type) => `name_${type}`,
  cleanup: (type) => `cleanup_${type}`,
  folded: (obj) => `folded_${obj}`,
  obj: (type, handle, fold) => `obj_${type}_${handle}_${fold}`,
  wrapper: (iname, fname) => `wrapper_${iname}_${fname}`,
  wrapped: (iname, fname) => `wrapped_${iname}_${fname}`,
  call: (obj, func, params) => `call_${obj}_${func}_${params.join(",")}`,
  body1: (type, obj, func, params) => [
    `body1_${type}_${obj}_${func}_${params.join(",")}`,
  ],
  body2: (_f, obj, func, params) => [
    `body2_${obj}_${func}_${params.join(",")}`,
  ],
  body3: (type, obj, func, params) => [
    `body3_${type}_${obj}_${func}_${params.join(",")}`,
  ],
  paramRet: (f) => [`paramRet_${f.name}`],
  return: (type, handle, fold) => `return_${type}_${handle}_${fold}`,
  funcDef: (name, params, returns, body) =>
    `funcDef_${name}_${params}_${returns}_${body}`,
};

describe("foldOrder", () => {
  const iface = (
    name: string,
    fold: boolean,
    returns: string[] = [],
  ): InterfaceType => ({
    name,
    singleton: false,
    handle: false,
    fold,
    callback: false,
    functions: returns.map((returnType, i) => ({
      name: `m${i}`,
      params: [],
      returnType: returnType as Type,
      returnOptional: false,
      throws: false,
      async: false,
      scoped: false,
    })),
  });

  const names = (interfaces: InterfaceType[]) =>
    foldOrder(interfaces).map((i) => i.name);

  it("should leave an api with no folds exactly as declared", () => {
    const interfaces = [iface("A", false, ["string"]), iface("B", false)];

    expect(foldOrder(interfaces)).toBe(interfaces);
  });

  // The stability that keeps every existing snapshot in place: a correctly ordered source
  // must come out unchanged, not merely valid.
  it("should not move anything when the producer is already declared first", () => {
    expect(
      names([iface("Root", false, ["Leaf"]), iface("Leaf", true, ["string"])]),
    ).toEqual(["Root", "Leaf"]);
  });

  it("should move a fold below its producer", () => {
    expect(
      names([iface("Leaf", true, ["string"]), iface("Root", false, ["Leaf"])]),
    ).toEqual(["Root", "Leaf"]);
  });

  // A two-level chain, declared upside down: `Mid` produces `Leaf` but is itself produced
  // by `Root`, so both have to move and one pass over the list is not enough.
  it("should order a whole chain, not just one link", () => {
    expect(
      names([
        iface("Leaf", true, ["string"]),
        iface("Mid", true, ["Leaf"]),
        iface("Root", false, ["Mid"]),
      ]),
    ).toEqual(["Root", "Mid", "Leaf"]);
  });

  // Which producer wins is FOLD001's business, and it reports the *second* — so the two
  // have to agree on which one that is. Producers keep their relative order.
  it("should keep two producers of one fold in declaration order", () => {
    expect(
      names([
        iface("Fold", true, ["string"]),
        iface("Second", false, ["Fold"]),
        iface("First", false, ["Fold"]),
      ]),
    ).toEqual(["Second", "First", "Fold"]);
  });

  // No ordering satisfies mutually producing folds. Terminating with broken output beats
  // spinning: the shape is invalid either way.
  it("should terminate on a cycle instead of looping", () => {
    expect(names([iface("A", true, ["B"]), iface("B", true, ["A"])])).toEqual([
      "A",
      "B",
    ]);
  });

  it("should ignore a method returning its own interface", () => {
    expect(names([iface("Self", true, ["Self"])])).toEqual(["Self"]);
  });
});

describe("typeToLang", () => {
  it("should map basic types correctly", () => {
    expect(typeToLang("boolean", typeMapper)).toBe("bool");
    expect(typeToLang("number", typeMapper)).toBe("int");
  });

  it("should map array types correctly", () => {
    expect(typeToLang("boolean[]", typeMapper)).toBe("bool[]");
    expect(typeToLang("number[]", typeMapper)).toBe("int[]");
  });

  it("should throw error for unknown types", () => {
    expect(() => typeToLang("unknown", typeMapper)).toThrow(
      "Unknown type: unknown",
    );
  });
});

describe("valueToLang", () => {
  it("should map basic values correctly", () => {
    expect(valueToLang(valueMapper, "boolean", "true", "prefix_")).toBe(
      "prefix_bool(true)",
    );
    expect(valueToLang(valueMapper, "number", "42", "prefix_")).toBe(
      "prefix_int(42)",
    );
  });

  // `toArray` is reached for *every* element type, basic ones included. It used to be
  // reached only for custom elements, because the element was resolved against the
  // scalar mapping first and the array was silently dropped (#43) — these three cases
  // returned `bool(true)` and `int(42)`, marshaling a whole slice as one scalar.
  it("should map array values through toArray, whatever the element", () => {
    expect(valueToLang(valueMapper, "boolean[]", "flags", "prefix_")).toBe(
      "prefix_boolean[](flags)",
    );
    expect(valueToLang(valueMapper, "number[]", "scores", "prefix_")).toBe(
      "prefix_number[](scores)",
    );
    // The prefix must survive the array path too — it carries `return ` for
    // array-typed return values (#11).
    expect(valueToLang(valueMapper, "CustomType[]", "Custom", "prefix_")).toBe(
      "prefix_CustomType[](Custom)",
    );
  });

  it("should throw error for unknown types", () => {
    expect(() =>
      valueToLang(valueMapper, "unknown", "value", "prefix_"),
    ).toThrow("Unknown type: unknown");
  });
});

describe("funcToLang", () => {
  const interfaceType: InterfaceType = {
    name: "TestInterface",
    handle: true,
    fold: true,
    callback: false,
    singleton: false,
    functions: [],
  };

  const functionType: FunctionType = {
    name: "testFunction",
    params: [{ name: "i", type: "number" }],
    returnType: "boolean",
    returnOptional: false,
    throws: false,
    async: false,
    scoped: false,
  };

  it("should generate function definition correctly", () => {
    const result = bridgeToLang(interfaceType, functionType, special, bridge);
    expect(result).toContain("funcDef_wrapper_TestInterface_testFunction");
  });

  it("should handle special cases correctly", () => {
    const specialFunctionType: FunctionType = {
      name: "specialFunction",
      params: [{ name: "hand", type: "HandleType" }],
      returnType: "Closer",
      returnOptional: false,
      throws: false,
      async: false,
      scoped: false,
    };
    const result = bridgeToLang(
      interfaceType,
      specialFunctionType,
      special,
      bridge,
    );
    expect(result).toContain("funcDef_wrapper_TestInterface_specialFunction");
  });
});
