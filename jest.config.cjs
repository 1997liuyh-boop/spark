const { createDefaultEsmPreset } = require("ts-jest");

const defaultEsmPreset = createDefaultEsmPreset({
  tsconfig: "tsconfig.test.json",
});

/** @type {import('jest').Config} */
module.exports = {
  ...defaultEsmPreset,
  testEnvironment: "node",
  roots: ["<rootDir>/src"],
  testMatch: ["**/__tests__/**/*.test.ts", "**/*.spec.ts"],
  moduleNameMapper: {
    "^(\\.{1,2}/.*)\\.js$": "$1",
  },
  collectCoverageFrom: [
    "src/**/*.ts",
    "!src/**/*.d.ts",
    "!src/**/__tests__/**",
  ],
  coverageDirectory: "coverage",
  coverageReporters: ["text", "lcov"],
};
