import { describe, expect, it } from "vitest";
import { fixtures } from "../../__tests__/fixtures.ts";
import { generateGoApi } from "../api.ts";

describe("generateGoApi", () => {
  for (const fixture of fixtures) {
    it(fixture.name, () => {
      const result = generateGoApi(fixture.name, fixture.api, "test", []);

      expect(result).toMatchSnapshot();
    });
  }
});
