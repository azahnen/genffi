import { describe, it, expect } from "@jest/globals";
import { DataType, getType } from "../schema.ts";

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
