import { greet, VERSION } from "../index.js";

describe("greet", () => {
  it("should greet with the given name", () => {
    expect(greet("Spark")).toBe("Hello, Spark! Welcome to Spark.");
  });

  it("should handle empty string", () => {
    expect(greet("")).toBe("Hello, ! Welcome to Spark.");
  });
});

describe("VERSION", () => {
  it("should be defined", () => {
    expect(VERSION).toBeDefined();
    expect(typeof VERSION).toBe("string");
  });
});
