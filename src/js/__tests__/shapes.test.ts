import { describe, expect, it } from "vitest";
import { bigintShapes } from "../shapes.ts";

const int64 = { type: "integer", format: "int64" } as const;
const ref = (to: string) => ({ $ref: `#/definitions/${to}` });

describe("bigintShapes", () => {
  it("should keep only the paths that lead to a bigint", () => {
    const shapes = bigintShapes({
      Doc: {
        Plain: { type: "object", properties: { n: { type: "number" } } },
        Doc: {
          type: "object",
          properties: {
            title: { type: "string" },
            id: int64,
            ids: { type: "array", items: int64 },
            byName: { type: "object", additionalProperties: int64 },
            plain: ref("Doc/Plain"),
          },
        },
      },
    });

    expect(Object.fromEntries(shapes)).toEqual({
      "Doc/Doc": {
        fields: {
          id: "bigint",
          ids: { items: "bigint" },
          byName: { values: "bigint" },
        },
      },
    });
  });

  it("should follow references, including recursive ones", () => {
    const shapes = bigintShapes({
      Tree: {
        Node: {
          type: "object",
          properties: {
            children: { type: "array", items: ref("Tree/Node") },
            leaf: ref("Tree/Leaf"),
          },
        },
        Leaf: { type: "object", properties: { size: int64 } },
      },
    });

    expect(shapes.get("Tree/Node")).toEqual({
      fields: {
        children: { items: { ref: "Tree/Node" } },
        leaf: { ref: "Tree/Leaf" },
      },
    });
  });

  it("should dispatch a discriminated @interface on its members' literals", () => {
    const shapes = bigintShapes({
      Shape: {
        Base: {
          interface: true,
          discriminator: "kind",
          type: "object",
          properties: { kind: { type: "string" } },
        },
        Big: {
          type: "object",
          properties: { kind: { type: "string", const: "Huge" }, size: int64 },
        },
        Small: {
          type: "object",
          properties: {
            kind: { type: "string", const: "Small" },
            size: { type: "number" },
          },
        },
      },
    } as never);

    expect(shapes.get("Shape/Base")).toEqual({
      tag: "kind",
      cases: { Huge: { ref: "Shape/Big" } },
    });
  });

  it("should be empty for a model without a bigint", () => {
    expect(
      bigintShapes({
        A: { B: { type: "object", properties: { n: { type: "integer" } } } },
      }).size,
    ).toBe(0);
  });
});
