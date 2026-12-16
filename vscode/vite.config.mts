import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

export default defineConfig({
  plugins: [svelte()],
  build: {
    outDir: "dist/webview",
    lib: { entry: "webview/main.ts", formats: ["es"], fileName: () => "session.js", cssFileName: "session" },
  },
});
