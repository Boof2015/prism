import type { DialogOptions, DialogResult } from '../types/dialog'
import { resolveTheme } from '../shared/themeState'
import type { FileBackedThemeLibrary } from './themeLibrary'
import { decodeThemeLink, validImportStem } from './themeLink'

export async function reviewThemeLink(
  uri: string,
  library: FileBackedThemeLibrary,
  showDialog: (options: DialogOptions) => Promise<DialogResult>,
) {
  const theme = decodeThemeLink(uri)
  const palette = resolveTheme(theme)
  const swatches = [palette.interface.bgPrimary, palette.interface.accent, palette.spectrum.line, palette.interface.textPrimary]
  let requested = theme.name
  let detail = theme.credit ? `By ${theme.credit}` : undefined

  for (;;) {
    const suggested = await library.suggestImportName(requested)
    if (suggested !== requested) detail = `${requested}.iro already exists.`
    const answer = await showDialog({
      type: 'prompt', title: 'Import linked theme',
      message: 'Save in Prism Themes',
      detail, defaultValue: suggested, themeSwatches: swatches,
      buttons: ['Import and apply', 'Cancel'], defaultId: 0, cancelId: 1,
    })
    if (answer.buttonIndex !== 0) return null
    if (typeof answer.value !== 'string' || !validImportStem(answer.value)) {
      requested = suggested
      detail = 'Choose a filename of up to 80 characters. Avoid reserved names, path characters, and leading dots or underscores.'
      continue
    }
    requested = answer.value
    const snapshot = await library.importNewTheme(theme, requested)
    if (snapshot) return snapshot
    detail = 'That filename was just taken. Confirm another name to continue.'
  }
}
