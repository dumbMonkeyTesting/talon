import { defineConfig } from "vite";
import { resolve } from "node:path";
// Two pages: the landing page (index.html) and the app (app/index.html, hash routes).
export default defineConfig({
  root: __dirname,
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: { input: { main: resolve(__dirname, "index.html"), app: resolve(__dirname, "app/index.html") } },
  },
});
