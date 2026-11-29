import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "pipeline",
    include: ["test/**/*.test.ts"],
    // The canon guards parse every data/canon file (and the offline Fandom cache): several seconds each when the
    // whole workspace runs in parallel, over vitest's 5 s default.
    testTimeout: 30_000,
  },
});
