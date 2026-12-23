import { test } from "bun:test";
import { type Before, type Connect, fill, verify } from "./suite.js";

/** One process fills the database, the ORM migrates it, and another process looks at it. */
export function upgradeStep(name: string, connect: Connect) {
  const file = Bun.file(`tests/upgrade/generated/${name.replaceAll(" ", "-")}.json`);
  const before = process.env.UPGRADE_STEP === "before";
  test(`${name}: ${before ? "the published version fills it" : "it is upgraded"}`, async () => {
    if (before) await Bun.write(file, JSON.stringify(await fill(connect)));
    else await verify(connect, (await file.json()) as Before);
  }, 60_000);
}
