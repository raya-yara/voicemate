import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";

// The repository-root .env, for running without Docker (absent in the image). Real environment
// variables win.
const envFile = fileURLToPath(new URL("../../../.env", import.meta.url));
let envError = false;
if (existsSync(envFile)) {
  try {
    process.loadEnvFile(envFile);
  } catch {
    envError = true;
  }
}

const config = loadConfig();
// Kept out of the repository: it holds the key shared with the extension.
config.bridgeFile ??= fileURLToPath(new URL("../../../.voicemate/bridge.json", import.meta.url));
const app = buildApp(config);

if (envError) app.log.warn("The .env file could not be read; continuing without it.");
for (const warning of config.warnings) app.log.warn(warning);
if (!config.ready) {
  app.log.warn(
    { missing: config.missing, invalid: config.invalid },
    "Some features are not configured; starting without them.",
  );
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    app.close().then(() => process.exit(0), () => process.exit(1));
  });
}

try {
  await app.listen({ host: config.host, port: config.port });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
