import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { admin } from "better-auth/plugins/admin";
import { type HelpdeskOptions, helpdesk } from "../src/index.js";
import { adapterOf, BASE_URL, createAuth, http, signUp, type TestAuth } from "./harness.js";

// Who somebody is comes from the session, what they may do from their row in the database.

/** Better Auth keeps sessions here, each with a copy of the user. */
const secondaryStorage = () => {
  const store = new Map<string, string>();
  return {
    get: (key: string) => store.get(key) ?? null,
    set: (key: string, value: string) => void store.set(key, value),
    delete: (key: string) => void store.delete(key),
    getAndDelete(key: string) {
      const value = store.get(key) ?? null;
      store.delete(key);
      return value;
    },
    increment(key: string) {
      const value = Number(store.get(key) ?? 0) + 1;
      store.set(key, String(value));
      return value;
    },
  };
};
const flag = (returned: boolean) =>
  ({ type: "boolean", required: false, input: false, returned }) as const;

async function setup(
  options: HelpdeskOptions,
  { storage = false, returned = true }: { storage?: boolean; returned?: boolean } = {},
) {
  const auth = await createAuth(options, {
    user: { additionalFields: { suspended: flag(returned), support: flag(returned) } },
    ...(storage && { secondaryStorage: secondaryStorage() }),
  });
  const user = await signUp(auth);
  const { internalAdapter } = await auth.$context;
  const adapter = await adapterOf(auth);
  const status = async () =>
    (await http(auth, "GET", "/helpdesk/ticket/list", { headers: user.headers })).status;
  return {
    auth,
    user,
    status,
    /** As an application does it, which also updates Better Auth's stored sessions. */
    viaBetterAuth: (data: Record<string, unknown>) => internalAdapter.updateUser(user.id, data),
    /** By SQL, another service or a database console. */
    inDatabase: (update: Record<string, unknown>) =>
      adapter.update({ model: "user", where: [{ field: "id", value: user.id }], update }),
    adapter,
  };
}

describe("the user that decides about roles", () => {
  const unlessSuspended: HelpdeskOptions = {
    agents: { resolveRoles: ({ user }) => (user.suspended ? null : "agent") },
  };
  const ifSupport: HelpdeskOptions = {
    agents: { resolveRoles: ({ user }) => (user.support ? "agent" : null) },
  };

  test("has the fields that Better Auth leaves out of sessions", async () => {
    const { auth, user, status, viaBetterAuth } = await setup(unlessSuspended, { returned: false });
    expect(await status()).toBe(200);
    await viaBetterAuth({ suspended: true });
    expect(await status()).toBe(403);
    const contact = { headers: user.headers, body: { email: "c@example.com" } };
    expect((await http(auth, "POST", "/helpdesk/contact/create", contact)).status).toBe(403);
    await viaBetterAuth({ suspended: false });
    expect(await status()).toBe(200);
  });

  for (const storage of [false, true]) {
    const where = storage ? "a secondary storage" : "the database";
    for (const way of ["viaBetterAuth", "inDatabase"] as const) {
      test(`loses a role at once with sessions in ${where}, removed ${way}`, async () => {
        const context = await setup(ifSupport, { storage });
        await context.viaBetterAuth({ support: true });
        expect(await context.status()).toBe(200);
        await context[way]({ support: false });
        expect(await context.status()).toBe(403);
      });

      test(`is suspended at once with sessions in ${where}, ${way}`, async () => {
        const context = await setup(unlessSuspended, { storage });
        expect(await context.status()).toBe(200);
        await context[way]({ suspended: true });
        expect(await context.status()).toBe(403);
      });
    }
  }

  test("must still exist", async () => {
    const { auth, user, status, adapter } = await setup(
      { agents: { resolveRoles: () => "agent" }, customers: { allowAnonymous: true } },
      { storage: true },
    );
    expect(await status()).toBe(200);
    const own = () =>
      http(auth, "GET", "/helpdesk/customer/ticket/list", { headers: user.headers });
    const file = () =>
      http(auth, "POST", "/helpdesk/customer/ticket/create", {
        headers: user.headers,
        body: { subject: "S", body: "B" },
      });
    expect([(await file()).status, (await own()).status]).toEqual([200, 200]);
    await adapter.delete({ model: "user", where: [{ field: "id", value: user.id }] });
    expect(await status()).toBe(401);
    expect([(await file()).status, (await own()).status]).toEqual([401, 401]);
  });

  describe("with the optional admin plugin", () => {
    async function withAdmin(options: HelpdeskOptions = {}) {
      const config = {
        baseURL: BASE_URL,
        secret: "test-secret-that-is-long-enough-for-better-auth",
        database: new Database(":memory:"),
        emailAndPassword: { enabled: true },
        logger: { disabled: true },
        secondaryStorage: secondaryStorage(),
        plugins: [admin(), helpdesk(options)],
      } satisfies BetterAuthOptions;
      await (await getMigrations(config)).runMigrations();
      const auth = betterAuth(config) as unknown as TestAuth;
      const user = await signUp(auth);
      const { internalAdapter } = await auth.$context;
      await internalAdapter.updateUser(user.id, { role: "admin" });
      const adapter = await adapterOf(auth);
      return {
        auth,
        user,
        status: async () =>
          (await http(auth, "GET", "/helpdesk/ticket/list", { headers: user.headers })).status,
        inDatabase: (update: Record<string, unknown>, id = user.id) =>
          adapter.update({ model: "user", where: [{ field: "id", value: id }], update }),
      };
    }

    test("`user.role` is the current one", async () => {
      const { status, inDatabase } = await withAdmin();
      expect(await status()).toBe(200);
      await inDatabase({ role: "user" });
      expect(await status()).toBe(403);
    });

    for (const [how, options] of [
      ["`user.role`", {}],
      ["`resolveRoles`", { agents: { resolveRoles: () => "admin" } }],
    ] as const) {
      test(`a banned user has no role by ${how}, until the ban expires`, async () => {
        const { auth, user, status, inDatabase } = await withAdmin(options);
        expect(await status()).toBe(200);
        await inDatabase({ banned: true });
        expect(await status()).toBe(403);
        await inDatabase({ banExpires: new Date(Date.now() + 60_000) });
        expect(await status()).toBe(403);
        await inDatabase({ banExpires: new Date(Date.now() - 1000) });
        expect(await status()).toBe(200);

        const colleague = await signUp(auth);
        await inDatabase({ role: "admin", banned: true }, colleague.id);
        const { ticket } = await auth.api.ingestHelpdeskTicket({
          body: { email: "c@example.com", subject: "S", body: "B" },
        });
        const assign = await http(auth, "POST", "/helpdesk/ticket/assign", {
          headers: user.headers,
          body: { ticketId: ticket.id, assigneeId: colleague.id },
        });
        expect(assign.json.code).toBe("INVALID_ASSIGNEE");
      });
    }
  });

  test("a field called `banned` means nothing without that plugin", async () => {
    const auth = await createAuth(
      { agents: { resolveRoles: () => "agent" } },
      { user: { additionalFields: { banned: { type: "boolean", required: false } } } },
    );
    const { id, headers } = await signUp(auth);
    await (await auth.$context).internalAdapter.updateUser(id, { banned: true });
    expect((await http(auth, "GET", "/helpdesk/ticket/list", { headers })).status).toBe(200);
  });
});

test("`canSubmit` and the contact get the current user too", async () => {
  const { auth, user, inDatabase } = await setup(
    { customers: { canSubmit: ({ user }) => !user?.suspended } },
    { storage: true, returned: false },
  );
  const submit = () =>
    http(auth, "POST", "/helpdesk/customer/ticket/create", {
      headers: user.headers,
      body: { subject: "S", body: "B" },
    });
  await inDatabase({ email: "new@example.com" });
  expect((await submit()).status).toBe(200);
  const contacts = await (await adapterOf(auth)).findMany({ model: "helpdeskContact" });
  expect(contacts).toMatchObject([{ email: "new@example.com", userId: user.id }]);
  await inDatabase({ suspended: true });
  expect((await submit()).json.code).toBe("SUBMISSION_NOT_ALLOWED");
});
