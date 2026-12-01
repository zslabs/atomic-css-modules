import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const tscBin = path.join(
  path.dirname(require.resolve('typescript/package.json')),
  'bin/tsc'
)
const pkgRoot = fileURLToPath(new URL('..', import.meta.url))

describe('commonjs exports', () => {
  it('loads all entrypoints from require() and resolves real webpack loader files', () => {
    const script = `
      const { existsSync } = require('node:fs')
      const path = require('node:path')
      const core = require('@zslabs/atomic-css-modules')
      const vite = require('@zslabs/atomic-css-modules/vite')
      const postcss = require('@zslabs/atomic-css-modules/postcss')
      const wp = require('@zslabs/atomic-css-modules/webpack')

      if (typeof core.processCssModules !== 'function') {
        throw new Error('missing processCssModules')
      }
      if (typeof vite.atomicCssModules !== 'function') {
        throw new Error('missing atomicCssModules')
      }
      if (typeof postcss.atomicCssModulesPostcss !== 'function') {
        throw new Error('missing atomicCssModulesPostcss')
      }
      if (typeof wp.AtomicCssModulesWebpackPlugin !== 'function') {
        throw new Error('missing AtomicCssModulesWebpackPlugin')
      }

      const created = new wp.AtomicCssModulesWebpackPlugin()
      const rules = []
      created.apply({
        context: process.cwd(),
        options: { mode: 'production', entry: {}, module: { rules } },
        hooks: {
          beforeRun: { tapPromise() {} },
          watchRun: { tapPromise() {} },
          finishMake: { tapPromise() {} },
        },
        getInfrastructureLogger() {
          return { info() {} }
        },
      })
      const loaders = []
      for (const rule of rules) {
        if (!rule || !Array.isArray(rule.use)) continue
        for (const entry of rule.use) {
          if (entry && typeof entry.loader === 'string') loaders.push(entry.loader)
        }
      }
      if (loaders.length < 3) {
        throw new Error('expected loader rules, got ' + loaders.join(', '))
      }
      const cjsDir = path.sep + path.join('dist', 'cjs') + path.sep
      for (const loader of loaders) {
        if (loader.includes(cjsDir)) {
          throw new Error('loader resolved inside dist/cjs: ' + loader)
        }
        if (!existsSync(loader)) throw new Error('missing loader ' + loader)
      }
    `
    expect(() =>
      execFileSync(process.execPath, ['--input-type=commonjs', '-e', script], {
        cwd: pkgRoot,
      })
    ).not.toThrow()
  })

  it('typechecks CommonJS consumers under NodeNext moduleResolution via package exports', () => {
    const dir = mkdtempSync(path.join(pkgRoot, 'dist', '.cjs-typecheck-'))
    try {
      const sample = path.join(dir, 'config.cts')
      const tsconfig = path.join(dir, 'tsconfig.json')
      writeFileSync(
        sample,
        [
          "import wp = require('@zslabs/atomic-css-modules/webpack')",
          "import core = require('@zslabs/atomic-css-modules')",
          'const plugin = new wp.AtomicCssModulesWebpackPlugin({ conflicts: "skip" })',
          'const res = core.processCssModules([], { registryImportPath: "./r.css" })',
          'export { plugin, res }',
          '',
        ].join('\n')
      )
      writeFileSync(
        tsconfig,
        JSON.stringify({
          compilerOptions: {
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            noEmit: true,
            skipLibCheck: true,
          },
          files: [sample],
        })
      )
      expect(() =>
        execFileSync(process.execPath, [tscBin, '-p', tsconfig], {
          cwd: pkgRoot,
          stdio: 'pipe',
        })
      ).not.toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
