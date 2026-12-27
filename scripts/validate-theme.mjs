// Checks this theme the way MindOs and the community registry will, offline
// and without dependencies:
//
//   node scripts/validate-theme.mjs                     check the folder
//   node scripts/validate-theme.mjs --tag 1.2.0         …and that the tag equals the manifest version
//   node scripts/validate-theme.mjs --package release   …and copy the release files into ./release
//
// The manifest rules come from scripts/lib/theme-rules.mjs, generated from
// MindOs's own source, so "valid here" means "valid in MindOs".
//
// Errors (exit code 1) are things MindOs or the registry will refuse.
// Warnings are things that work but are probably mistakes.
import { copyFile, mkdir, readFile, rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  checkThemeCompatibility,
  isSafeRegistryUrl,
  parseThemeManifest,
  parseThemeVersionsJson,
  THEME_CSS_VARIABLES,
  THEME_FILES,
  THEME_LIMITS,
  THEME_OPTIONAL_ASSETS,
  THEME_REQUIRED_ASSETS
} from './lib/theme-rules.mjs'

/** Values left over from the template that should be replaced before publishing. */
export const TEMPLATE_PLACEHOLDERS = { author: 'Your Name', authorUrl: 'https://github.com/your-github-name' }

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

async function readIfPresent(path, maxBytes) {
  let info
  try {
    info = await stat(path)
  } catch {
    return { missing: true }
  }
  if (!info.isFile()) return { missing: true }
  if (info.size > maxBytes) return { tooLarge: true, size: info.size }
  return { bytes: await readFile(path) }
}

function decodeUtf8(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '')
  } catch {
    return null
  }
}

/** Removes comments and string contents so the CSS checks below don't match inside them. */
function stripCssCommentsAndStrings(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""')
}

/**
 * Advisory checks on theme.css (never errors: CSS is free-form, and MindOs
 * applies it as it is). Exported for tests.
 * @param {string} css
 * @param {string[]} modes
 * @returns {string[]} warnings
 */
export function lintThemeCss(css, modes) {
  const warnings = []
  const code = stripCssCommentsAndStrings(css)
  const raw = css.replace(/\/\*[\s\S]*?\*\//g, ' ')
  if (/@import\b/i.test(code)) warnings.push('`@import` does nothing in MindOs: the theme is applied as one block of text, and remote files are blocked. Put everything in theme.css.')
  if (/url\(\s*["']?\s*(https?:)?\/\//i.test(raw)) {
    warnings.push('`url(...)` points to the network. MindOs blocks network requests from themes, so it will not load. Embed images and fonts as data: URIs instead.')
  }
  const declared = new Set([...code.matchAll(/(--[A-Za-z0-9_-]+)\s*:/g)].map((match) => match[1]))
  const undocumented = [...declared].filter((name) => !THEME_CSS_VARIABLES.includes(name))
  if (undocumented.length > 0) {
    warnings.push(`These variables aren't part of the documented theme API and may stop working in a later MindOs version: ${undocumented.slice(0, 10).join(', ')}${undocumented.length > 10 ? ', …' : ''}`)
  }
  if (/(^|[\s,}])\s*:root\s*\{[^}]*--/m.test(code)) {
    warnings.push("A plain `:root { --… }` block loses to MindOs's own light/dark and accent rules. Use `:root[data-scheme='dark']` / `:root[data-scheme='light']`.")
  }
  if (/\[data-theme\s*[=~|^$*]?=?/.test(code)) {
    warnings.push("Prefer `[data-scheme='dark'|'light']` to `[data-theme]`: data-theme can be \"system\", data-scheme is what is actually shown.")
  }
  for (const mode of modes) {
    const pattern = new RegExp(`data-scheme\\s*=\\s*["']?${mode}`, 'i')
    if (!pattern.test(raw)) warnings.push(`manifest.json says the theme supports "${mode}", but theme.css has no [data-scheme='${mode}'] rule.`)
  }
  for (const mode of ['dark', 'light']) {
    if (!modes.includes(mode) && new RegExp(`data-scheme\\s*=\\s*["']?${mode}`, 'i').test(raw)) {
      warnings.push(`theme.css styles "${mode}", but manifest.json's "modes" doesn't list it (Browse filters by modes).`)
    }
  }
  if (!/color-scheme\s*:/.test(code)) warnings.push('Set `color-scheme: dark` / `light` in each scheme block so scrollbars and form controls match.')
  return warnings
}

/**
 * Validates a theme folder. Returns { errors, warnings, manifest }.
 * @param {string} dir
 * @param {{ tag?: string, appVersion?: string }} [options]
 */
export async function validateThemeFolder(dir, options = {}) {
  const errors = []
  const warnings = []
  let manifest = null

  // manifest.json
  const manifestFile = await readIfPresent(join(dir, THEME_FILES.manifest), THEME_LIMITS.maxManifestBytes)
  if (manifestFile.missing) errors.push('manifest.json is missing.')
  else if (manifestFile.tooLarge) errors.push(`manifest.json is larger than ${THEME_LIMITS.maxManifestBytes} bytes.`)
  else {
    const text = decodeUtf8(manifestFile.bytes)
    let raw
    if (text === null) errors.push('manifest.json is not valid UTF-8 text.')
    else {
      try {
        raw = JSON.parse(text)
      } catch (error) {
        errors.push(`manifest.json is not valid JSON (${error.message}).`)
      }
    }
    if (raw !== undefined) {
      const parsed = parseThemeManifest(raw, { requireReleaseVersion: true })
      if (!parsed.ok) errors.push(...parsed.errors.map((issue) => `manifest.json: ${issue.message}`))
      warnings.push(...parsed.warnings.map((issue) => `manifest.json: ${issue.message}`))
      if (parsed.ok) {
        manifest = parsed.manifest
        const known = new Set(['id', 'name', 'version', 'author', 'minAppVersion', 'authorUrl', 'description', 'modes'])
        const unknown = Object.keys(raw).filter((key) => !known.has(key))
        if (unknown.length > 0) warnings.push(`manifest.json has fields MindOs ignores: ${unknown.join(', ')}.`)
        if (!manifest.description) warnings.push('manifest.json has no "description". The registry entry needs one, and it should match.')
        if (manifest.author === TEMPLATE_PLACEHOLDERS.author) warnings.push('manifest.json still has the template\'s "author". Put your name.')
        if (raw.authorUrl === TEMPLATE_PLACEHOLDERS.authorUrl) warnings.push('manifest.json still has the template\'s "authorUrl". Put your own address, or remove it.')
        if (manifest.id === 'harbor' && manifest.author === TEMPLATE_PLACEHOLDERS.author) warnings.push('manifest.json still has the template\'s id "harbor". Choose your own id.')
        if (options.appVersion) {
          const compatibility = checkThemeCompatibility(manifest, options.appVersion)
          if (!compatibility.compatible) warnings.push(compatibility.issue.message)
        }
      }
    }
  }

  // theme.css
  const cssFile = await readIfPresent(join(dir, THEME_FILES.css), THEME_LIMITS.maxCssBytes)
  if (cssFile.missing) errors.push('theme.css is missing.')
  else if (cssFile.tooLarge) errors.push(`theme.css is larger than ${THEME_LIMITS.maxCssBytes / (1024 * 1024)} MB.`)
  else {
    const css = decodeUtf8(cssFile.bytes)
    if (css === null) errors.push('theme.css is not valid UTF-8 text. Save it as UTF-8.')
    else if (css.trim() === '') errors.push('theme.css is empty.')
    else warnings.push(...lintThemeCss(css, manifest?.modes ?? ['dark', 'light']).map((message) => `theme.css: ${message}`))
  }

  // screenshot.png (optional)
  const screenshot = await readIfPresent(join(dir, THEME_FILES.screenshot), THEME_LIMITS.maxScreenshotBytes)
  if (screenshot.tooLarge) errors.push(`screenshot.png is larger than ${THEME_LIMITS.maxScreenshotBytes / (1024 * 1024)} MB.`)
  else if (screenshot.bytes && !PNG_SIGNATURE.every((value, index) => screenshot.bytes[index] === value)) errors.push('screenshot.png is not a PNG image.')
  else if (screenshot.missing) warnings.push('No screenshot.png: Browse will show the theme without a picture.')

  // versions.json (optional)
  const versionsFile = await readIfPresent(join(dir, THEME_FILES.versions), THEME_LIMITS.maxManifestBytes)
  if (versionsFile.bytes) {
    let raw
    try {
      raw = JSON.parse(decodeUtf8(versionsFile.bytes) ?? '')
    } catch {
      errors.push('versions.json is not valid JSON.')
    }
    if (raw !== undefined) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) errors.push('versions.json must be an object: { "<theme version>": "<minAppVersion>" }.')
      else {
        const kept = parseThemeVersionsJson(raw)
        const dropped = Object.keys(raw).filter((key) => !(key in kept))
        if (dropped.length > 0) warnings.push(`versions.json entries MindOs ignores (versions must be MAJOR.MINOR.PATCH, values MindOs versions): ${dropped.join(', ')}.`)
        if (manifest && !(manifest.version in kept)) warnings.push(`versions.json has no entry for the current version ${manifest.version}.`)
      }
    }
  }

  // Repository files the registry asks for.
  if ((await readIfPresent(join(dir, 'README.md'), 1024 * 1024)).missing) warnings.push('No README.md: the registry requires one, and Browse shows it.')
  if ((await readIfPresent(join(dir, 'LICENSE'), 1024 * 1024)).missing) warnings.push('No LICENSE file: the registry requires one.')
  if (manifest?.authorUrl && !isSafeRegistryUrl(manifest.authorUrl)) errors.push('"authorUrl" must be an https address.')

  if (options.tag !== undefined && manifest && options.tag !== manifest.version) {
    errors.push(`The tag "${options.tag}" must equal the version in manifest.json ("${manifest.version}"), without a "v".`)
  }
  return { errors, warnings, manifest }
}

/** Copies the release assets MindOs downloads into `outDir` (emptied first). */
export async function packageRelease(dir, outDir) {
  await rm(outDir, { recursive: true, force: true })
  await mkdir(outDir, { recursive: true })
  const copied = []
  for (const name of [...THEME_REQUIRED_ASSETS, ...THEME_OPTIONAL_ASSETS]) {
    try {
      await copyFile(join(dir, name), join(outDir, name))
      copied.push(name)
    } catch (error) {
      if (THEME_REQUIRED_ASSETS.includes(name)) throw error
    }
  }
  return copied
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2)
  const valueOf = (flag) => {
    const index = args.indexOf(flag)
    return index >= 0 ? args[index + 1] : undefined
  }
  const dir = resolve(valueOf('--dir') ?? '.')
  const result = await validateThemeFolder(dir, { tag: valueOf('--tag') })
  for (const message of result.errors) console.log(`✖ ${message}`)
  for (const message of result.warnings) console.log(`⚠ ${message}`)
  if (result.errors.length > 0) {
    console.log(`\n${result.errors.length} error(s). MindOs or the registry would refuse this theme.`)
    process.exit(1)
  }
  const out = valueOf('--package')
  if (out) console.log(`Release files: ${(await packageRelease(dir, resolve(out))).join(', ')} → ${out}`)
  console.log(`\n✔ ${result.manifest.name} ${result.manifest.version} is valid${result.warnings.length ? ` (${result.warnings.length} warning(s))` : ''}.`)
}
