import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    setupFiles: ["./tests/worker/helpers/base64-shim.ts"],
    restoreMocks: true,
  },
});
