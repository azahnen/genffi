import { describe, expect, it } from "vitest";
import {
  DataType,
  enumMembers,
  getDefault,
  getType,
  getValue,
} from "../schema.ts";

// echo the DataType back so the dispatch itself is what gets asserted, not any
// one target language's spelling of it
const echo = (type: DataType, innerType?: string) =>
  innerType ? `${type}<${innerType}>` : type;

describe("getType numeric dispatch", () => {
  const cases: [string, object, string][] = [
    ["number", { type: "number" }, DataType.NUMBER],
    ["integer", { type: "integer" }, DataType.INTEGER],
    [
      "integer with int64 format",
      { type: "integer", format: "int64" },
      DataType.INTEGER64,
    ],
    [
      "integer with an unrelated format",
      { type: "integer", format: "int32" },
      DataType.INTEGER,
    ],
    [
      "number with an int64 format",
      // format alone must not promote a number: TJS writes int64 only alongside
      // `type: "integer"`, and a float is not an integer
      { type: "number", format: "int64" },
      DataType.NUMBER,
    ],
    [
      "array of int64",
      { type: "array", items: { type: "integer", format: "int64" } },
      `${DataType.ARRAY}<${DataType.INTEGER64}>`,
    ],
  ];

  cases.forEach(([name, schema, expected]) => {
    it(`should map ${name}`, () => {
      expect(getType(schema, echo)).toBe(expected);
    });
  });
});

// `const`, `default` and `enum` are typed `JSONSchema7Type`, so objects and arrays type-check
// their way into the emitted source, where they used to render as `[object Object]`
describe("getValue value narrowing", () => {
  it("should emit a scalar const unchanged", () => {
    expect(getValue({ const: "OpenStore" })).toBe(`"OpenStore"`);
  });

  const rejected: [string, object][] = [
    ["an object const", { const: { a: 1 } }],
    ["an array const", { const: ["a", "b"] }],
  ];

  rejected.forEach(([name, schema]) => {
    it(`should reject ${name}`, () => {
      expect(() => getValue(schema, "", false, "command")).toThrow(
        /Unsupported "const" value for "command"/,
      );
    });
  });
});

describe("getDefault value narrowing", () => {
  const cases: [string, object, string][] = [
    ["a string default", { type: "string", default: "x" }, `"x"`],
    ["a number default", { type: "number", default: 42 }, "42"],
    ["a boolean default", { type: "boolean", default: false }, "false"],
    ["a null default", { default: null }, "null"],
    ["no default at all", { type: "string" }, ""],
  ];

  cases.forEach(([name, schema, expected]) => {
    it(`should emit ${name}`, () => {
      expect(getDefault(schema, "cfg")).toBe(expected);
    });
  });

  const rejected: [string, object][] = [
    ["an object default", { type: "object", default: { a: 1 } }],
    ["an array default", { type: "array", default: ["a", "b"] }],
  ];

  rejected.forEach(([name, schema]) => {
    it(`should reject ${name}`, () => {
      expect(() => getDefault(schema, "cfg")).toThrow(
        /Unsupported "default" value for "cfg"/,
      );
    });
  });
});

describe("enumMembers", () => {
  it("should pass string members through", () => {
    expect(enumMembers({ enum: ["A", "B"] }, "Mode")).toEqual(["A", "B"]);
  });

  // enum by `$ref` alone: `isEnum` accepts it, but there is no member list to render
  it("should yield no members for an enum without an enum keyword", () => {
    expect(enumMembers({ $ref: "#/definitions/Enums/Mode" }, "Mode")).toEqual(
      [],
    );
  });

  const rejected: [string, object][] = [
    ["a numeric member", { enum: ["A", 1] }],
    ["an object member", { enum: ["A", { x: 1 }] }],
  ];

  rejected.forEach(([name, schema]) => {
    it(`should reject ${name}`, () => {
      expect(() => enumMembers(schema, "Mode")).toThrow(
        /Unsupported "enum" member in "Mode"/,
      );
    });
  });
});
