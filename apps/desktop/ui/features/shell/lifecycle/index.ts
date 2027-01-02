/**
 * Narrow facade for shell runtime lifecycle, continuation barriers, exit confirmation, and host fallback notice.
 */

export { useDeepLinkStore } from "./deepLinkStore";
export { bootShellLifecycle } from "./shellLifecycleCoordinator";
export { startThreadActivityCoordinator } from "./threadActivityCoordinator";
export {
  resolveWindowTitleContext,
  subscribeHostWakeClockSync,
  subscribeUnreadBadgeSync,
  useWindowTitleSync,
} from "./windowAttentionSync";
