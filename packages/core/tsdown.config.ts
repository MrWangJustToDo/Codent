import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts", "src/dev.ts"],
  format: ["esm"],
  dts: {
    entry: ["src/index.ts"],
  },
  // The pnpm patch is needed by consumers of the published Core package too.
  deps: { alwaysBundle: [/^@tanstack\/ai-openai$/] },
  clean: true,
});
