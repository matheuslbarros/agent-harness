import { describe, expect, it } from "vitest";
import { showInput } from "../src/render.ts";

describe("showInput", () => {
  it("leaves out null fields, which only mean the default", () => {
    expect(showInput({ path: "calc.py", offset: null, limit: null })).toBe('{"path":"calc.py"}');
    expect(showInput({ path: null })).toBe("");
    expect(showInput(["a"])).toBe('["a"]');
  });
});
