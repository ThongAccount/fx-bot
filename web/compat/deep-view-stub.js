// Deep-view fences are a DS-Bot diagram feature that fx-bot does not use.
// The vendored window imports this entry point; keep it inert.
export const DEEP_VIEW_FENCE_LANGUAGES = []
export const DEEP_VIEW_HTML_FENCE_LANGUAGES = []
export const english = {}
export const uiEn = {}
export const uiZh = {}
export const DeepViewFence = () => null
export const DeepViewHtmlFence = () => null
export const createWorkspaceImageResolver = () => () => Promise.resolve(undefined)
export default {
  DEEP_VIEW_FENCE_LANGUAGES,
  DEEP_VIEW_HTML_FENCE_LANGUAGES,
  english,
  uiEn,
  uiZh,
  DeepViewFence,
  DeepViewHtmlFence,
  createWorkspaceImageResolver,
}
