import preact from "@preact/preset-vite";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";

export default defineConfig({
  root: "src/web",
  plugins: [preact(), tailwindcss()],
  build: {
    outDir: "../../dist/web",
    emptyOutDir: true,
  },
  server: {
    proxy: {
      "/api": {
        target: "http://127.0.0.1:3001",
        changeOrigin: true,
        ws: true,
      },
    },
  },
  test: {
    root: fileURLToPath(new URL(".", import.meta.url)),
    include: ["tests/**/*.test.ts"],
    environment: "node",
  },
  lint: {
    ignorePatterns: ["dist/**"],
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  fmt: {
    ignorePatterns: ["dist/**", "pnpm-lock.yaml"],
  },
  pack: {
    entry: {
      "server/main": "src/server/main.ts",
    },
    outDir: "dist",
    platform: "node",
    target: "node26",
    format: "esm",
    deps: {
      neverBundle: true,
    },
    dts: false,
    clean: ["dist/server"],
    sourcemap: false,
    minify: false,
  },
});
