import { Glob } from "bun";

// Measures the build and fails when it outgrows its budget. Run after `bun run build`.
const BUDGET_GZIP_BYTES = { "index.js": 11_000, "client.js": 700 };

const kib = (bytes: number) => `${(bytes / 1024).toFixed(1)} KiB`;
let failed = false;

for (const [file, budget] of Object.entries(BUDGET_GZIP_BYTES)) {
  const path = `dist/${file}`;
  const raw = await Bun.file(path).bytes();
  const build = await Bun.build({ entrypoints: [path], packages: "external", minify: true });
  const [output] = build.outputs;
  if (!output) throw new Error(`Could not minify ${path}`);
  const minified = new Uint8Array(await output.arrayBuffer());
  const gzip = Bun.gzipSync(minified, { level: 9 }).length;
  const over = gzip > budget;
  failed ||= over;
  console.log(
    `${file.padEnd(10)} ESM ${kib(raw.length)} | minified ${kib(minified.length)} | gzip ${kib(gzip)} (budget ${kib(budget)})${over ? " OVER BUDGET" : ""}`,
  );
}

let types = 0;
for await (const file of new Glob("**/*.d.ts").scan("dist/types")) {
  types += Bun.file(`dist/types/${file}`).size;
}
const { dependencies, peerDependencies } = await Bun.file("package.json").json();
console.log(`types      ${kib(types)}`);
console.log(`runtime dependencies: ${Object.keys(dependencies).join(", ")}`);
console.log(`peer dependencies: ${Object.keys(peerDependencies).join(", ")}`);
if (failed) process.exit(1);
