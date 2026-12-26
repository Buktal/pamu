/**
 * Public facade for Pamu's animated two-eyed agent avatar and 10-color selector.
 */

export { AgentAvatar } from "./AgentAvatar";
export {
  AGENT_AVATAR_PICKER_ORDER,
  AgentAvatarColorPicker,
} from "./AgentAvatarColorPicker";
export {
  type AgentFaceState,
  BASE_AGENT_EXPRESSION,
  resetAgentFaceDom,
  startAgentFaceMotion,
} from "./agentAvatarMotion";
