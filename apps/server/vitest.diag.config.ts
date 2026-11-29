// TEMPORARY DIAGNOSTIC: the real, unchanged browser tests, with the calls timed.
import { defineConfig } from "vitest/config";

export default defineConfig({ test: { include: ["test/browser.test.ts"], setupFiles: ["./diagnostics/trace.ts"] } });
