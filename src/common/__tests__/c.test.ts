import { describe, expect, it } from "vitest";
import { typeToC } from "../c.ts";

describe("typeToC", () => {
  // These are C spellings, not cgo ones. `longlong` is what *cgo* calls it; the header
  // needs `long long`, and the test used to pin the cgo spelling — so a `bigint` struct
  // field emitted a type the C compiler does not know.
  const testCases = [
    { input: "boolean", expected: "short" },
    { input: "number", expected: "double" },
    { input: "bigint", expected: "long long" },
    { input: "int", expected: "int" },
    { input: "int[]", expected: "int*" },
    { input: "void", expected: "" },
    { input: "string", expected: "char*" },
    { input: "string[]", expected: "char**" },
    { input: "Uint8Array", expected: "char*" },
    { input: "MyStruct", expected: "MyStruct" },
    { input: "MyStruct[]", expected: "MyStruct*" },
  ];

  testCases.forEach(({ input, expected }) => {
    it(`should return '${expected}' for '${input}'`, () => {
      const result = typeToC(input);
      expect(result).toBe(expected);
    });
  });

  it("should throw error for tuples like '[number,string]'", () => {
    expect(() => {
      typeToC("[number,string]");
    }).toThrowError("Tuples not supported: [number,string]");
  });

  it("should throw error for unknown lowercase type like 'myunknown'", () => {
    expect(() => {
      typeToC("myunknown");
    }).toThrowError("Unknown type: myunknown");
  });
});
