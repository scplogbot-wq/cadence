import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  assetsInclude: ["**/*.frag", "**/*.vert"],
  esbuild: {
    drop: ["debugger"],
    pure: ["console.debug", "console.log"],
  },
  build: {
    target: "es2022",
    cssCodeSplit: true,
    sourcemap: false,
    minify: "esbuild",
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/@coderline/alphatab")) return "sheet-music";
          if (id.includes("node_modules/hls.js")) return "hls";
          if (id.includes("node_modules/react") || id.includes("node_modules/scheduler")) {
            return "react-vendor";
          }
          if (id.includes("node_modules/lucide-react")) return "icons";
        },
      },
    },
  },
});
