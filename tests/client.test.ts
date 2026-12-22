import { expect, test } from "bun:test";
import { createAuthClient } from "better-auth/client";
import { helpdeskClient } from "../src/client.js";
import { BASE_URL, createAuth, signUp, type TestAuth } from "./harness.js";

function clientFor(auth: TestAuth, headers = new Headers(), token?: () => string | null) {
  const requests: Request[] = [];
  const client = createAuthClient({
    baseURL: BASE_URL,
    plugins: [helpdeskClient(token && { customerToken: token })],
    fetchOptions: {
      customFetchImpl: async (input, init) => {
        const request = new Request(input as string, init as RequestInit);
        for (const [key, value] of headers) request.headers.set(key, value);
        request.headers.set("origin", BASE_URL);
        requests.push(request);
        return auth.handler(request);
      },
    },
  });
  return { client, requests };
}

test("an agent works through the typed client over HTTP", async () => {
  const auth = await createAuth({ agents: { resolveRoles: () => "admin" } });
  const { client } = clientFor(auth, (await signUp(auth)).headers);

  const contact = await client.helpdesk.contact.create({ email: "c@example.com", name: "C" });
  const created = await client.helpdesk.ticket.create({
    contactId: contact.data?.contact.id ?? "",
    subject: "From the client",
    body: "Hello",
  });
  expect(created.error).toBeNull();
  const ticket = created.data?.ticket;
  // Compile-time check that the response type is inferred, not `any`.
  const subject: string | undefined = ticket?.subject;
  expect(subject).toBe("From the client");
  const invalid = await client.helpdesk.ticket.update({
    ticketId: ticket?.id ?? "",
    // @ts-expect-error `nope` is not a ticket status
    status: "nope",
  });
  expect(invalid.error?.status).toBe(400);

  const list = await client.helpdesk.ticket.list({
    query: { status: ["open", "pending"], limit: 5, unassigned: true },
  });
  expect(list.data?.items.map((item) => item.id)).toEqual([ticket?.id ?? ""]);
  expect((await client.helpdesk.ticket.list()).data?.items).toHaveLength(1);
  const none = await client.helpdesk.ticket.list({ query: { status: "closed" } });
  expect(none.data?.items).toEqual([]);
  const all = await client.helpdesk.ticket.list({ query: { unassigned: false } });
  expect(all.data?.items).toHaveLength(1);

  const missing = await client.helpdesk.ticket.get({ query: { ticketId: "missing" } });
  expect(missing.error).toMatchObject({ status: 404, code: "TICKET_NOT_FOUND" });
});

test("the visitor token goes to customer endpoints only", async () => {
  const auth = await createAuth({
    agents: { resolveRoles: () => null },
    customers: { allowAnonymous: true },
  });
  let token: string | null = null;
  const { client, requests } = clientFor(auth, undefined, () => token);
  const { data } = await client.helpdesk.customer.ticket.create({
    email: "v@example.com",
    subject: "S",
    body: "B",
  });
  token = data?.accessToken ?? null;
  expect(token).toBeString();

  const query = { ticketId: data?.ticket.id ?? "" };
  const mine = await client.helpdesk.customer.ticket.get({ query });
  expect(mine.data?.subject).toBe("S");
  expect(requests.at(-1)?.headers.get("x-helpdesk-token")).toBe(token);
  await client.helpdesk.ticket.get({ query });
  expect(requests.at(-1)?.headers.get("x-helpdesk-token")).toBeNull();
  await client.getSession();
  expect(requests.at(-1)?.headers.get("x-helpdesk-token")).toBeNull();
});
