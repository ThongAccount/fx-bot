// Local stand-in for the reply assembler the vendored interface imports.
// fx-bot sends committed session events, never partial reply chunks, so this
// assembler is not used by the compatibility server. It stays small and safe
// in case a stream frame arrives.
export function assembleAssistantStream(initial = []) {
  const chunks = Array.isArray(initial) ? [...initial] : []
  return {
    get chunks() { return chunks },
    push(chunk) {
      chunks.push(chunk)
      return this
    },
    text() {
      let out = ''
      for (const entry of chunks) {
        const chunk = entry?.chunk ?? entry
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text
      }
      return out
    },
  }
}
