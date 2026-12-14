import { defineConfig } from "vite"
import { gui } from "@opencode/plugin/gui/vite"

// Builds the Voice settings page and composer pill (src/gui.tsx) into dist/gui-experimental.cjs.
export default defineConfig({
  plugins: [gui()],
})
