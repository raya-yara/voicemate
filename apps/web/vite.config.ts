import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The browser only talks to its own origin: /api/* is forwarded to the server here in development
// and by nginx in Docker, so no CORS configuration is needed.
const proxy = {
  "/api": {
    target: "http://127.0.0.1:3001",
    ws: true, // the live browser view
    rewrite: (path: string) => path.replace(/^\/api/, ""),
  },
};

export default defineConfig({
  plugins: [react()],
  server: { host: "127.0.0.1", port: 5173, proxy },
  preview: { host: "127.0.0.1", port: 4173, proxy },
});
