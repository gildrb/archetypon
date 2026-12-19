import { defineConfig, type EnvironmentOptions } from "vite-plus";

// The browser build. `vp build` turns web/src into the plain ES modules the
// page loads, next to archetypon.wasm: app.js, worker.js, and wasi.js. Each
// is built on its own so app.js and worker.js stay self-contained; only
// worker.js imports ./wasi.js, as the page's copies expect.
function entry(name: string, external: string[] = []): EnvironmentOptions {
  return {
    consumer: "client",
    build: {
      outDir: "web",
      emptyOutDir: false,
      copyPublicDir: false,
      minify: false,
      target: "es2024",
      modulePreload: false,
      rollupOptions: {
        input: { [name]: `web/src/${name}.ts` },
        external,
        preserveEntrySignatures: "strict",
        output: { format: "es", entryFileNames: "[name].js" },
      },
    },
  };
}

export default defineConfig({
  appType: "custom",
  publicDir: false,
  environments: {
    // The default environment builds the page script.
    client: entry("app"),
    worker: entry("worker", ["./wasi.js"]),
    wasi: entry("wasi"),
  },
  builder: {},
  // `vp pack` emits what pages that drive worker.js themselves need: the
  // protocol (web/protocol.js, .d.ts) and the worker pool that speaks it
  // (web/pool.js, .d.ts).
  pack: {
    entry: { protocol: "web/src/protocol.ts", pool: "web/src/pool.ts" },
    outDir: "web",
    format: "esm",
    dts: true,
    fixedExtension: false,
    clean: false,
    platform: "browser",
  },
  // Only the TypeScript is formatted by vp; the rest keeps its own style.
  fmt: {
    tabWidth: 2,
    printWidth: 80,
    ignorePatterns: [
      "**/*.toml",
      "**/*.md",
      "web/*.*",
      "target/**",
      "crates/**",
      "tests/**",
      "assets/**",
    ],
  },
  lint: {
    ignorePatterns: ["web/*.js", "web/*.d.ts", "target/**"],
    plugins: ["typescript", "unicorn", "oxc", "import"],
    categories: { correctness: "error", suspicious: "error" },
    rules: {
      "typescript/no-explicit-any": "error",
      "typescript/no-non-null-assertion": "error",
      "typescript/consistent-type-assertions": [
        "error",
        { assertionStyle: "never" },
      ],
      "typescript/consistent-type-definitions": ["error", "type"],
      "typescript/switch-exhaustiveness-check": "error",
      "typescript/no-floating-promises": "error",
      "typescript/no-misused-promises": "error",
      "no-var": "error",
      "prefer-const": "error",
      eqeqeq: "error",
    },
    options: { typeAware: true, typeCheck: true },
  },
});
