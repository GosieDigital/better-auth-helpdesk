// Compiled against the packed package. An unresolved type would silently become
// `any`, so every check below fails to compile if that happens.
import { type HelpdeskRepository, helpdesk, type Ticket } from "@gosiedigital/better-auth-helpdesk";
import { helpdeskClient } from "@gosiedigital/better-auth-helpdesk/client";
import { betterAuth } from "better-auth";
import { createAuthClient } from "better-auth/client";

type IsAny<T> = 0 extends 1 & T ? true : false;
const no = <T>(_: IsAny<T> extends true ? never : false) => {};

export const auth = betterAuth({
  plugins: [
    helpdesk({
      tenancy: "organization",
      hooks: {
        afterMessageSend: (event) => {
          no<typeof event.data.visibility>(false);
        },
      },
    }),
  ],
});
export const client = createAuthClient({ plugins: [helpdeskClient()] });

export async function check(repository: HelpdeskRepository) {
  const ticket = await auth.api.getHelpdeskTicket({ query: { ticketId: "t" }, headers: {} });
  no<typeof ticket>(false);
  ticket satisfies Ticket;
  // @ts-expect-error `nope` is not a status
  await auth.api.updateHelpdeskTicket({ body: { ticketId: "t", status: "nope" }, headers: {} });

  const { data } = await client.helpdesk.ticket.list({ query: { status: "open" } });
  no<typeof data>(false);
  const status: Ticket["status"] | undefined = data?.items[0]?.status;
  // @ts-expect-error the client has no such operation
  await client.helpdesk.ticket.explode();
  // @ts-expect-error a scope is mandatory
  await repository.tickets.findById("t");
  return status;
}
