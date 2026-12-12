// Build native/disclaim.c into out/native/disclaim, on macOS only: the helper
// ssh is started through there (see that file). One universal binary for
// both architectures, ad-hoc signed, since Apple Silicon runs nothing
// unsigned. Packaging puts it next to the app's executable (package.json,
// mac.extraFiles). Elsewhere there is nothing to build.
//
// Usage: node scripts/build-native.mjs [outfile]
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
export const DEFAULT_OUT = join(root, 'out/native/disclaim')

export function buildDisclaim(outfile = DEFAULT_OUT) {
  if (process.platform !== 'darwin') return null
  mkdirSync(dirname(outfile), { recursive: true })
  execFileSync('clang', [
    '-O2',
    '-Wall',
    '-Werror',
    '-arch', 'arm64',
    '-arch', 'x86_64',
    // The oldest macOS the bundled Electron runs on.
    '-mmacosx-version-min=11.0',
    '-o', outfile,
    join(root, 'native/disclaim.c'),
  ], { stdio: 'inherit' })
  // Quiet: it says "replacing existing signature" every time; a failure still throws.
  execFileSync('codesign', ['--force', '--sign', '-', outfile], { stdio: ['ignore', 'ignore', 'pipe'] })
  return outfile
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const built = buildDisclaim(process.argv[2])
  console.log(built ?? 'not macOS: no native helper to build')
}
