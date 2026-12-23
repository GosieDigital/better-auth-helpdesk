import { expect, test } from "bun:test";
import { Glob } from "bun";
import { createAuth } from "./harness.js";

// The helpdesk must work on Better Auth alone. What it can do there is shown by every test that
// runs in single-tenant mode, and by the integration suites. These make sure they stay that way.

test("single-tenant tests run without any other plugin", async () => {
  const auth = await createAuth();
  expect(auth.options.plugins?.map(({ id }) => id as string)).toEqual(["helpdesk"]);
  const { tables } = await auth.$context;
  for (const table of ["organization", "member", "team"]) expect(tables).not.toHaveProperty(table);
  // Fields of the admin plugin.
  for (const field of ["role", "banned"]) expect(tables.user?.fields).not.toHaveProperty(field);
});

test("the source imports neither the admin plugin nor any other", async () => {
  for await (const file of new Glob("src/**/*.ts").scan()) {
    expect([file, (await Bun.file(file).text()).match(/from "better-auth\/plugins[^"]*"/)]).toEqual(
      [file, null],
    );
  }
});

test("no query has an OR, which another adapter could join with the scope filter", async () => {
  for await (const file of new Glob("src/**/*.ts").scan()) {
    expect([file, (await Bun.file(file).text()).includes("connector:")]).toEqual([file, false]);
  }
});
