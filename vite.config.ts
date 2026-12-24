import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const rootDir = resolve(import.meta.dirname, "renderer");
const outDir = resolve(import.meta.dirname, "desktop", "renderer-dist");

export default defineConfig({
  root: rootDir,
  base: "./",
  plugins: [
    react(),
    {
      name: "blush-font-license",
      generateBundle() {
        this.emitFile({
          type: "asset",
          fileName: "OFL.txt",
          source: readFileSync(resolve(rootDir, "ui", "fonts", "OFL.txt")),
        });
      },
    },
  ],
  build: {
    outDir,
    emptyOutDir: true,
    minify: true,
    target: "esnext",
    rollupOptions: {
      input: resolve(rootDir, "index.html"),
    },
  },
});
