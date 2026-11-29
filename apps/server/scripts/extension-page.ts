// Writes the extension's copy of the page functions. A test fails if the two ever differ.
import { writeFileSync } from "node:fs";
import { EXTENSION_PAGE } from "../src/browser/page-script.js";

writeFileSync(new URL("../../../adral-chrome-extension/voicemate/page.js", import.meta.url), EXTENSION_PAGE);
