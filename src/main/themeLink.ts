import { gunzipSync } from 'node:zlib'
import { parseThemeFileContent, serializeThemeFile } from '../shared/themeState'
import { MAX_THEME_LINK_LENGTH, MAX_THEME_PAYLOAD_BYTES, THEME_LINK_PREFIX } from '../shared/themeLink'
import type { PrismTheme } from '../types/theme'

const unsafeText = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u
const deviceName = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])[ ]*(?:\.|$)/i

export function validImportStem(name: string): boolean {
  return name.length > 0 && name.length <= 80 && name === name.trim()
    && !/^[._]|[.]$|[<>:"/\\|?*\uD800-\uDFFF]/u.test(name) && !unsafeText.test(name)
    && !deviceName.test(name) && !Object.hasOwn(Object.prototype, name)
    && Buffer.byteLength(name + '.iro') <= 255
}

// Accept only the canonical .iro text that the editor's serializer produces.
// The ordinary file importer intentionally accepts legacy and hand-edited formats.
export function decodeThemeLink(uri: string): PrismTheme {
  const invalid = () => new Error('This theme link is incomplete or unsupported. Export the .iro file from the editor instead.')
  if (uri.length > MAX_THEME_LINK_LENGTH || !uri.startsWith(THEME_LINK_PREFIX)) throw invalid()
  const data = uri.slice(THEME_LINK_PREFIX.length)
  if (!data || /[^A-Za-z0-9_-]/.test(data)) throw invalid()
  try {
    const bytes = Buffer.from(data, 'base64url')
    if (bytes.toString('base64url') !== data) throw invalid()
    const json = gunzipSync(bytes, { maxOutputLength: MAX_THEME_PAYLOAD_BYTES })
    const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(json))
    if (!payload || typeof payload.name !== 'string' || typeof payload.file !== 'string'
      || Object.keys(payload).length !== 2) throw invalid()
    const name = validImportStem(payload.name) ? payload.name : 'Imported theme'
    const theme = parseThemeFileContent(payload.file, name)
    const flat = theme.controls.flatControls
    if ((flat !== undefined && flat !== 'true' && flat !== 'false')
      || [theme.credit, theme.description, theme.website].some(value => value && unsafeText.test(value))
      || serializeThemeFile(theme) !== payload.file) throw invalid()
    return theme
  } catch {
    throw invalid()
  }
}
