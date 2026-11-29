import { defineConfig } from "vitest/config";

// Only the real tests: dist may hold copies.
export default defineConfig({ test: { include: ["test/**/*.test.ts"] } });
