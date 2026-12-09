/**
 * Google Antigravity in-app OAuth login, cancellation, logout, and model refresh entry points
 * bound directly to `desktopTransport`.
 */
import { desktopTransport } from "./desktop";
import { isAntigravityAuthEvent } from "./eventGuards";

export { isAntigravityAuthEvent };

export const {
  startAntigravityLogin,
  cancelAntigravityLogin,
  logoutAntigravity,
  refreshAntigravityModels,
  subscribeAntigravityAuthEvents,
} = desktopTransport;
