import type { GenericEndpointContext } from "better-auth";
import { getAuthoritativeSessionFromCtx } from "better-auth/api";
import { emailContact, normalizeEmail } from "../core/contacts.js";
import { HelpdeskError } from "../core/errors.js";
import type { HelpdeskScope } from "../core/scope.js";
import type { Contact, HelpdeskAccess } from "../core/types.js";
import { type HelpdeskRuntime, type HelpdeskUser, SINGLE_TENANT_SCOPE } from "./runtime.js";

/** Carries a customer's ticket access token. A header, so it stays out of URLs and logs. */
export const TOKEN_HEADER = "x-helpdesk-token";

/*
 * The only place where client input becomes a scope. Requested organization ids
 * are looked up and replaced by the id stored in the database.
 */

/** Access for the signed-in user as an agent. Requires a session middleware to have run. */
export async function agentAccess(
  runtime: HelpdeskRuntime,
  session: { user: { id: string }; session: Record<string, unknown> },
  requestedOrganizationId: string | undefined,
  { needsTeams = false }: { needsTeams?: boolean | undefined } = {},
): Promise<HelpdeskAccess> {
  const user = await runtime.findUser(session.user.id);
  if (!user) throw new HelpdeskError("HELPDESK_UNAUTHORIZED");
  let scope = SINGLE_TENANT_SCOPE;
  let role: string | null = null;
  if (runtime.organizationMode) {
    const organizationId = requestedOrganizationId ?? session.session.activeOrganizationId;
    if (typeof organizationId !== "string") throw new HelpdeskError("ORGANIZATION_REQUIRED");
    const member = await runtime.findMembership(organizationId, user.id);
    // Same answer whether the organization is missing or the user is not in it.
    if (!member) throw new HelpdeskError("HELPDESK_FORBIDDEN");
    ({ scope, role } = member);
  }
  const permissions = await runtime.permissionsOf(user, scope, role);
  if (permissions.size === 0) throw new HelpdeskError("HELPDESK_FORBIDDEN");
  // Read for each request, so that leaving a team works at once. With `ticket:read` it changes
  // nothing, except for a caller that asks for their teams.
  const teamIds =
    needsTeams || (permissions.has("ticket:read-team") && !permissions.has("ticket:read"))
      ? await runtime.teamIdsOf(scope, user.id)
      : new Set<string>();
  return { scope, actor: { type: "agent", userId: user.id, permissions, teamIds } };
}

/** Access to a customer's existing tickets, by access token or by session. */
export async function customerAccess(
  runtime: HelpdeskRuntime,
  ctx: GenericEndpointContext,
  requestedOrganizationId: string | undefined,
): Promise<HelpdeskAccess> {
  const token = ctx.headers?.get(TOKEN_HEADER);
  if (token) {
    const access = await runtime.service.accessFromToken(token);
    if (
      !access ||
      // Issued before the tenancy mode was changed.
      (access.scope.type === "organization") !== runtime.organizationMode ||
      // The organization may be deleted and its helpdesk not purged yet.
      !(await requestedScope(runtime, access.scope.id))
    ) {
      throw new HelpdeskError("HELPDESK_UNAUTHORIZED");
    }
    return access;
  }
  // Not the cookie cache: a revoked session must stop working at once.
  const session = await getAuthoritativeSessionFromCtx(ctx);
  // In a secondary storage, a session can outlive its user.
  if (!session || !(await runtime.findUser(session.user.id))) {
    throw new HelpdeskError("HELPDESK_UNAUTHORIZED");
  }
  const scope = await requestedScope(runtime, requestedOrganizationId);
  const contact =
    scope &&
    (await runtime.repository.contacts.findByIdentityKey(scope, userIdentityKey(session.user.id)));
  // Same answer whether the organization is missing or the user has no tickets in it.
  if (!contact) throw new HelpdeskError("CONTACT_NOT_FOUND");
  return { scope, actor: { type: "customer", contactId: contact.id } };
}

/** Access to create a ticket. Applies the host's submission policy. */
export async function submitterAccess(
  runtime: HelpdeskRuntime,
  ctx: GenericEndpointContext,
  input: {
    organizationId?: string | undefined;
    email?: string | undefined;
    name?: string | undefined;
  },
): Promise<{
  scope: HelpdeskScope;
  /** Separate, so that it can be repeated without asking `canSubmit` again. */
  findContact: () => Promise<Contact>;
  /** The typed address of a visitor, which nobody has checked. */
  sender: string | undefined;
}> {
  const { allowAnonymous = false, canSubmit } = runtime.options.customers ?? {};
  const session = await getAuthoritativeSessionFromCtx(ctx);
  const user = session && (await runtime.findUser(session.user.id));
  if (session && !user) throw new HelpdeskError("HELPDESK_UNAUTHORIZED");
  // A session wins over a typed address: the contact must be who Better Auth says it is.
  const email = user ? user.email : input.email;
  if (!user && !allowAnonymous) throw new HelpdeskError("HELPDESK_UNAUTHORIZED");
  if (!email) throw new HelpdeskError("SUBMISSION_NOT_ALLOWED", "An email address is required");

  const scope = await publicScope(runtime, input.organizationId);
  const allowed = canSubmit
    ? await canSubmit({ scope, user, email: normalizeEmail(email), headers: ctx.headers })
    : !runtime.organizationMode;
  if (!allowed) throw new HelpdeskError("SUBMISSION_NOT_ALLOWED");

  return {
    scope,
    findContact: async () =>
      user
        ? userContact(runtime, scope, user)
        : (
            await runtime.repository.contacts.findOrCreate(
              scope,
              await emailContact({ email, name: input.name }),
            )
          ).contact,
    sender: user ? undefined : normalizeEmail(email),
  };
}

/** The user's contact, brought up to date with their account each time they file a ticket. */
async function userContact(
  { repository, service, findUser }: HelpdeskRuntime,
  scope: HelpdeskScope,
  user: HelpdeskUser,
): Promise<Contact> {
  // Again, because `canSubmit` may have been slow.
  const readAccount = async () => {
    const account = await findUser(user.id);
    if (account) return account;
    // Its deletion may have come before the contact, which nobody could merge or change then.
    await repository.transaction((tx) => tx.forgetUser(user.id));
    throw new HelpdeskError("HELPDESK_UNAUTHORIZED");
  };
  const find = async () => {
    const input = {
      ...profileOf(user),
      identityKey: userIdentityKey(user.id),
      userId: user.id,
      createdAt: new Date(),
    };
    try {
      return (await repository.contacts.findOrCreate(scope, input)).contact;
    } catch (error) {
      // A foreign key refuses the contact of a deleted account.
      await readAccount();
      throw error;
    }
  };
  let contact = await find();
  for (let tries = 1; ; tries++) {
    // After the contact: if somebody updates the contact from here on, its version refuses what we
    // have read. And after our own write, because the account may have changed back before it.
    const current = profileOf(await readAccount());
    if (
      // It keeps changing. The ticket is theirs in any case, and tokens are checked when used.
      tries === 5 ||
      (contact.email === current.email &&
        contact.emailVerified === current.emailVerified &&
        contact.name === current.name)
    ) {
      return contact;
    }
    contact = (await service.followAccount(scope, contact, current)) ?? (await find());
  }
}

const profileOf = (user: HelpdeskUser) => ({
  email: normalizeEmail(user.email),
  emailVerified: user.emailVerified,
  // Better Auth allows line breaks here; a contact's name must be safe in a mail header.
  name: user.name?.replace(/\p{Cc}+/gu, " ").trim() || null,
});

/** The scope a caller names without proving membership. Grants nothing by itself. */
export async function publicScope(
  runtime: HelpdeskRuntime,
  requestedOrganizationId: string | undefined,
): Promise<HelpdeskScope> {
  const scope = await requestedScope(runtime, requestedOrganizationId);
  if (!scope) throw new HelpdeskError("SUBMISSION_NOT_ALLOWED");
  return scope;
}

/** Null if the organization does not exist. */
async function requestedScope(
  runtime: HelpdeskRuntime,
  organizationId: string | undefined,
): Promise<HelpdeskScope | null> {
  if (!runtime.organizationMode) return SINGLE_TENANT_SCOPE;
  if (!organizationId) throw new HelpdeskError("ORGANIZATION_REQUIRED");
  return runtime.findOrganizationScope(organizationId);
}

const userIdentityKey = (userId: string) => `user:${userId}`;
