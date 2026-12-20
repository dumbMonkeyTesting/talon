import { defineConfig } from "vite";
import { resolve } from "node:path";
// Env files (.env, .env.mainnet) are read from the project root; only VITE_* values reach the site.
// Two pages: the landing page (index.html) and the app (app/index.html, hash routes).
export default defineConfig({
  root: __dirname,
  envDir: resolve(__dirname, ".."),
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: { input: { main: resolve(__dirname, "index.html"), app: resolve(__dirname, "app/index.html") } },
  },
});
