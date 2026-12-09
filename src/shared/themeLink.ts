// Shared with the web editor. Keep the v1 wire format stable for published links.
export const THEME_LINK_PREFIX = 'prism://theme/import/v1?data='
export const MAX_THEME_LINK_LENGTH = 2000
export const MAX_THEME_PAYLOAD_BYTES = 16 * 1024

export async function encodeThemeLink(name: string, file: string): Promise<string | null> {
  const json = new Blob([JSON.stringify({ name, file })])
  if (json.size > MAX_THEME_PAYLOAD_BYTES) return null
  const compressed = json.stream().pipeThrough(new CompressionStream('gzip'))
  const bytes = new Uint8Array(await new Response(compressed).arrayBuffer())
  const data = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const uri = THEME_LINK_PREFIX + data
  return uri.length <= MAX_THEME_LINK_LENGTH ? uri : null
}
