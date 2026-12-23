export { HelpdeskError, type HelpdeskErrorCode } from "./core/errors.js";
export {
  DEFAULT_ROLES,
  HELPDESK_PERMISSIONS,
  type HelpdeskPermission,
  type HelpdeskRoles,
} from "./core/permissions.js";
export type { HelpdeskScope } from "./core/scope.js";
export type * from "./core/types.js";
export type { OutboxOptions, SweepResult } from "./events/dispatcher.js";
export type * from "./events/events.js";
export type {
  HelpdeskAfterHook,
  HelpdeskAfterHooks,
  HelpdeskBeforeHooks,
  HelpdeskHooks,
  TicketPatch,
} from "./events/hooks.js";
export { helpdesk } from "./plugin/index.js";
export type {
  HelpdeskOptions,
  HelpdeskRoleResolver,
} from "./plugin/options.js";
export type * from "./providers/contracts.js";
export type * from "./repositories/contract.js";
