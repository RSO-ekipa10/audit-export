import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig(
  { ignores: ["dist/", "coverage/", "reports/", "node_modules/"] },
  {
    files: ["**/*.ts"],
    extends: [js.configs.recommended, tseslint.configs.recommendedTypeChecked],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", ignoreRestSiblings: true }],
    },
  },
  {
    files: ["**/*.js"],
    extends: [js.configs.recommended],
  },
  {
    // Plain Node ES modules that are run by hand.
    files: ["scripts/**/*.mjs"],
    extends: [js.configs.recommended],
    languageOptions: { globals: { URL: "readonly" } },
  },
  {
    // The export is plain TypeScript that runs in unit tests without a Functions host. Only the adapter and the
    // registration may know the host library.
    files: ["src/**/*.ts"],
    ignores: ["src/handler.ts", "src/functions/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [{ group: ["@azure/functions"], message: "Only src/handler.ts and src/functions/ talk to the Functions host." }] },
      ],
    },
  },
  {
    files: ["tests/**/*.ts"],
    rules: {
      // Parsed JSON bodies and the contract documents are untyped in tests on purpose.
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
);
