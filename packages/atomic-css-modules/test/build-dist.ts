import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const tscBin = path.join(
  path.dirname(require.resolve('typescript/package.json')),
  'bin/tsc'
)

/** webpack/Rspack load loaders by file path and CJS tests require `dist/cjs/`. */
export default function setup(): void {
  const cwd = fileURLToPath(new URL('..', import.meta.url))
  execFileSync(process.execPath, [tscBin, '-p', 'tsconfig.json'], {
    cwd,
    stdio: 'inherit',
  })
  execFileSync(process.execPath, ['./scripts/build-cjs.mjs'], {
    cwd,
    stdio: 'inherit',
  })
}
