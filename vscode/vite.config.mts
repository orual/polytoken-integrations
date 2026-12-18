import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

export default defineConfig({
  plugins: [svelte(), {
    name: "polytoken-toolbar-icons",
    buildStart() {
      // Command icons are standalone images, unlike the activity bar's tinted mask.
      const mark = readFileSync(new URL("./media/polytoken.svg", import.meta.url), "utf8");
      for (const [theme, colour] of Object.entries({ light: "#424242", dark: "#ffffff" })) {
        this.emitFile({ type: "asset", fileName: `polytoken-${theme}.svg`,
          source: mark.replace(/color="[^"]+"/, `color="${colour}"`) });
      }
    },
  }],
  build: {
    outDir: "dist/webview",
    lib: { entry: "webview/main.ts", formats: ["es"], fileName: () => "session.js", cssFileName: "session" },
  },
});
