import { defineConfig, type Plugin } from "vite";
import vue from "@vitejs/plugin-vue";

// Android 11's x86_64 WebView under software emulation can convert undefined
// to INT_MAX during a bitwise operation. Initialize Vue scheduler flags first.
const emulatorFlags: Plugin = {
  name: "android-lab-scheduler",
  transform(source, id) {
    if (!id.endsWith("/@vue/runtime-core/dist/runtime-core.esm-bundler.js")) return;
    return source
      .replace(/\b((?:instance\.)?job|cb)\.flags ([&|])= /g, "$1.flags = ($1.flags ?? 0) $2 ")
      .replace(/\b((?:instance\.)?job|cb)\.flags & /g, "($1.flags ?? 0) & ");
  },
};
export default defineConfig(({ mode }) =>
  mode === "android-lab"
    ? { plugins: [vue(), emulatorFlags], build: { target: "chrome83" } }
    : { plugins: [vue()] },
);
