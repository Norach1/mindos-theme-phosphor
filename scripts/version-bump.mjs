// Run by `npm version <patch|minor|major>` (the "version" script): copies
// the new package.json version into manifest.json and records it in
// versions.json with the current minAppVersion, so all three agree before
// npm commits and tags. The tag is the plain version ("1.2.0", no "v"),
// which is what MindOs downloads from (see .npmrc).
import { readFile, writeFile } from 'node:fs/promises'

const version = process.env.npm_package_version ?? JSON.parse(await readFile('package.json', 'utf8')).version
const manifest = JSON.parse(await readFile('manifest.json', 'utf8'))
manifest.version = version
await writeFile('manifest.json', `${JSON.stringify(manifest, null, 2)}\n`)

let versions = {}
try {
  versions = JSON.parse(await readFile('versions.json', 'utf8'))
} catch {
  // First release with versions.json.
}
versions[version] = manifest.minAppVersion ?? '0.2.0'
await writeFile('versions.json', `${JSON.stringify(versions, null, 2)}\n`)
console.log(`manifest.json and versions.json set to ${version}`)
