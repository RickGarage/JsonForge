import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@": resolve(__dirname, "src"),
      "@core": resolve(__dirname, "src/core"),
      "@ui": resolve(__dirname, "src/ui"),
      "@platform": resolve(__dirname, "src/platform"),
      "@state": resolve(__dirname, "src/state"),
      "@hooks": resolve(__dirname, "src/hooks")
    }
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx", "electron/**/*.test.ts"],
    environmentMatchGlobs: [
      ["**/src/state/**", "jsdom"],
      ["**/src/ui/**", "jsdom"],
      ["**/src/core/notifications/**", "jsdom"]
    ],
    globals: false,
    restoreMocks: true
  }
});
