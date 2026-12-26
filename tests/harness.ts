import { Database } from "bun:sqlite";
import { type BetterAuthOptions, betterAuth, type DBAdapter } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { organization } from "better-auth/plugins/organization";
import { type HelpdeskOptions, helpdesk } from "../src/index.js";
import { createBetterAuthRepository } from "../src/repositories/better-auth.js";

export const BASE_URL = "http://localhost:3000";

export type TestDatabase = NonNullable<BetterAuthOptions["database"]>;

/**
 * A real Better Auth instance on a migrated database (in-memory SQLite by default). In
 * single-tenant mode the helpdesk is its only plugin, so every such test proves that it needs
 * neither `organization()` nor `admin()`.
 */
export async function createAuth(
  options: HelpdeskOptions = {},
  overrides: Partial<Omit<BetterAuthOptions, "plugins">> = {},
) {
  const auth = betterAuth({
    baseURL: BASE_URL,
    secret: "test-secret-that-is-long-enough-for-better-auth",
    database: new Database(":memory:"),
    emailAndPassword: { enabled: true },
    // Expected rejections are asserted on, not read from the log.
    logger: { disabled: true },
    rateLimit: { enabled: false },
    ...overrides,
    // The type always has the organization endpoints, for the tests that do use them.
    plugins: [
      ...(options.tenancy === "organization" ? [organizations()] : []),
      helpdesk(options),
    ] as unknown as [ReturnType<typeof organizations>, ReturnType<typeof helpdesk>],
  });
  // Surfaces a configuration the plugin refuses.
  await auth.$context;
  await (await getMigrations(auth.options)).runMigrations();
  return auth;
}

const organizations = () => organization({ teams: { enabled: true } });

/**
 * The same id as some databases see it: MySQL ignores case, and `07` is the number 7. Null where
 * the database compares exactly.
 */
export function respell(id: string, database: string, generateId?: string): string | null {
  if (generateId === "serial") return `0${id}`;
  if (generateId !== "uuid" && !database.includes("MySQL")) return null;
  return id === id.toUpperCase() ? id.toLowerCase() : id.toUpperCase();
}

export type TestAuth = Awaited<ReturnType<typeof createAuth>>;

/** The adapter with its option-specific type widened, as plugins receive it. */
export const adapterOf = async (auth: TestAuth) =>
  (await auth.$context).adapter as unknown as DBAdapter;

export const repositoryOf = async (auth: TestAuth) =>
  createBetterAuthRepository(await adapterOf(auth));

export interface TestUser {
  id: string;
  email: string;
  headers: Headers;
}

let counter = 0;

export async function signUp(
  auth: Pick<TestAuth, "handler">,
  email = `user${++counter}@example.com`,
): Promise<TestUser> {
  const response = await auth.handler(
    new Request(`${BASE_URL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE_URL },
      body: JSON.stringify({ email, password: "password1234", name: email.split("@")[0] }),
    }),
  );
  if (!response.ok) throw new Error(`Sign up failed: ${response.status} ${await response.text()}`);
  const { user } = (await response.json()) as { user: { id: string } };
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  return { id: user.id, email, headers: new Headers({ cookie }) };
}

/** An organization with an owner; `join` adds members. */
export async function createOrganization(auth: TestAuth, slug: string) {
  const owner = await signUp(auth);
  const created = await auth.api.createOrganization({
    body: { name: slug, slug },
    headers: owner.headers,
  });
  if (!created) throw new Error("Organization was not created");
  return {
    id: created.id,
    owner,
    async join(role: "member" | "admin", user?: TestUser) {
      const member = user ?? (await signUp(auth));
      await auth.api.addMember({ body: { organizationId: created.id, userId: member.id, role } });
      return member;
    },
  };
}

/** The error code of a call that must fail. Fails the test if the call succeeds. */
export async function codeOf(call: Promise<unknown> | (() => Promise<unknown>)): Promise<string> {
  try {
    await (typeof call === "function" ? call() : call);
  } catch (error) {
    const { body, code, message } = error as {
      body?: { code?: string };
      code?: string;
      message?: string;
    };
    return body?.code ?? code ?? `uncoded: ${message}`;
  }
  throw new Error("Expected the call to be rejected, but it succeeded");
}

export async function http(
  auth: Pick<TestAuth, "handler">,
  method: "GET" | "POST",
  path: string,
  init: { headers?: Headers; body?: unknown } = {},
) {
  const headers = new Headers(init.headers);
  headers.set("origin", BASE_URL);
  if (init.body !== undefined) headers.set("content-type", "application/json");
  const response = await auth.handler(
    new Request(`${BASE_URL}/api/auth${path}`, {
      method,
      headers,
      ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
    }),
  );
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    text,
    json: text && JSON.parse(text),
  };
}

/**
 * MySQL ended one of two requests that created the same contact at the same moment. An open issue
 * since 0.0.3: nothing is stored, and the visitor gets the error. Drizzle wraps it, and its schema has
 * other names. See https://github.com/GosieDigital/better-auth-helpdesk/issues/9
 */
export const createdTwice = (error: { code?: string; sql?: string; cause?: unknown }): boolean =>
  error.code === "ER_LOCK_DEADLOCK"
    ? /^insert into `helpdesk(Contact|_contact)`/i.test(error.sql ?? "")
    : error.cause instanceof Error && createdTwice(error.cause);
