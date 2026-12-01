import { defineConfig } from "tsup";

export default defineConfig({
  // index.ts → published stdio CLI; http.ts → hosted Streamable HTTP sidecar;
  // tdm.ts → the short `tdm` command, which loads index.js at run time.
  entry: ["src/index.ts", "src/http.ts", "src/tdm.ts"],
  format: ["esm"],
  outDir: "dist",
  splitting: false,
  clean: true,
  banner: {
    js: "#!/usr/bin/env node",
  },
});
