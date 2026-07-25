import { describe, it, expect } from "@jest/globals";
import { generateApi } from "../api.ts";

// resolved against the repo root, which is jest's rootDir
const fixture = (name: string) =>
  `src/common/__tests__/${name}.fixtures.ts`;

// the two fixtures are identical apart from where the enum sits in the source,
// so resolution must not depend on which one it is
describe.each([["enum-param"], ["enum-last"]])(
  "generateApi enum resolution (%s)",
  (name) => {
    const api = generateApi(fixture(name));

    it("should discover the enum", () => {
      expect(api.enums.map((e) => e.name)).toEqual(["SourceType"]);
    });

    it("should flag struct properties of an enum type", () => {
      const props = api.structs.find((s) => s.name === "StoreSource")
        ?.properties;

      expect(props).toEqual([
        { name: "src", type: "string", enum: false },
        { name: "typ", type: "SourceType", enum: true },
      ]);
    });

    it("should flag function params of an enum type", () => {
      const load = api.interfaces
        .find((i) => i.name === "Loader")
        ?.functions.find((f) => f.name === "load");

      // compared against the param *type*, not its name — a param named `typ`
      // whose type is `SourceType` was previously never flagged
      expect(load?.params).toEqual([
        { name: "typ", type: "SourceType", enum: true },
      ]);
    });

    it("should not flag function params of a non-enum custom type", () => {
      const describeFn = api.interfaces
        .find((i) => i.name === "Loader")
        ?.functions.find((f) => f.name === "describe");

      expect(describeFn?.params).toEqual([
        { name: "source", type: "StoreSource", enum: false },
      ]);
    });
  }
);
