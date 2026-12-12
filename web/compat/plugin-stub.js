// The vendored window can load DeepSeek Harness interface plugins. fx-bot does not
// run that plugin host, so the plugin entry points resolve here and do nothing.
const noop = () => {}

export const Service = class {}
export const Context = class {}
export const Schema = { any: () => ({}) }
export const slots = { register: noop, get: () => undefined }
export default { Service, Context, Schema, slots }
