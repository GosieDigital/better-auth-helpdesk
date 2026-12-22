import { rm } from "node:fs/promises";

await rm("dist", { recursive: true, force: true });

const [javascript, types] = await Promise.all([
  Bun.build({
    entrypoints: ["src/index.ts", "src/client.ts"],
    outdir: "dist",
    target: "browser", // No Node or Bun APIs: the output must run on any runtime.
    format: "esm",
    packages: "external",
  }),
  Bun.spawn(["bunx", "tsc", "-p", "tsconfig.build.json"], { stdout: "inherit", stderr: "inherit" })
    .exited,
]);

if (!javascript.success || types !== 0) {
  for (const log of javascript.logs) console.error(log);
  process.exit(1);
}
