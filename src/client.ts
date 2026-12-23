import type { BetterAuthClientPlugin } from "better-auth/client";
import type { helpdesk } from "./plugin/index.js";

export interface HelpdeskClientOptions {
  /**
   * Returns the access token of the ticket a visitor is looking at. It is sent
   * only to the helpdesk's customer endpoints.
   */
  customerToken?: () => string | null | undefined;
}

/** Better Auth client plugin. All calls are inferred from the server plugin. */
export const helpdeskClient = ({ customerToken }: HelpdeskClientOptions = {}) =>
  ({
    id: "helpdesk",
    $InferServerPlugin: {} as ReturnType<typeof helpdesk>,
    pathMethods: {
      "/helpdesk/agent/me": "GET",
      "/helpdesk/ticket/get": "GET",
      "/helpdesk/ticket/get-by-number": "GET",
      "/helpdesk/ticket/list": "GET",
      "/helpdesk/conversation/list": "GET",
      "/helpdesk/message/list": "GET",
      "/helpdesk/contact/get": "GET",
      "/helpdesk/contact/list": "GET",
      "/helpdesk/event/list-dead": "GET",
      "/helpdesk/customer/ticket/get": "GET",
      "/helpdesk/customer/ticket/list": "GET",
      "/helpdesk/customer/conversation/list": "GET",
      "/helpdesk/customer/message/list": "GET",
    },
    // Annotated so that the published types refer to Better Auth only.
    fetchPlugins: (customerToken && [
      {
        id: "helpdesk-customer-token",
        name: "Helpdesk customer token",
        init(url, options) {
          const token = url.startsWith("/helpdesk/customer/") && customerToken();
          if (!token) return { url, options };
          const headers = new Headers(options?.headers as HeadersInit | undefined);
          headers.set("x-helpdesk-token", token);
          return { url, options: { ...options, headers } };
        },
      },
    ]) as BetterAuthClientPlugin["fetchPlugins"],
  }) satisfies BetterAuthClientPlugin;
