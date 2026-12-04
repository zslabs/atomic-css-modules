import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { build } from 'esbuild'

const external = ['lightningcss', 'mdn-data', 'postcss', 'vite']
const entries = [
  ['src/index.ts', 'dist/cjs/index.cjs'],
  ['src/vite-plugin.ts', 'dist/cjs/vite-plugin.cjs'],
  ['src/postcss-plugin.ts', 'dist/cjs/postcss-plugin.cjs'],
  ['src/webpack-plugin.ts', 'dist/cjs/webpack-plugin.cjs'],
]

await Promise.all(
  entries.map(([entryPoint, outfile]) =>
    build({
      entryPoints: [entryPoint],
      outfile,
      bundle: true,
      format: 'cjs',
      platform: 'node',
      external,
      banner: {
        js: "const importMetaUrl = require('node:url').pathToFileURL(__filename).href;",
      },
      define: {
        'import.meta.url': 'importMetaUrl',
      },
    })
  )
)

async function emitCjsDeclarations(dir = 'dist', rel = '') {
  const current = path.join(dir, rel)
  const items = await readdir(current, { withFileTypes: true })
  await Promise.all(
    items.map(async (item) => {
      if (rel === '' && item.name === 'cjs') return
      const nextRel = path.join(rel, item.name)
      if (item.isDirectory()) {
        await emitCjsDeclarations(dir, nextRel)
        return
      }
      if (!item.name.endsWith('.d.ts')) return
      const content = await readFile(path.join(dir, nextRel), 'utf8')
      const rewritten = content.replace(
        /(from\s+['"]\.\.?\/[^'"]+)\.js(['"])/g,
        '$1.cjs$2'
      )
      const outPath = path.join(
        dir,
        'cjs',
        nextRel.replace(/\.d\.ts$/, '.d.cts')
      )
      await mkdir(path.dirname(outPath), { recursive: true })
      await writeFile(outPath, rewritten, 'utf8')
    })
  )
}

await emitCjsDeclarations()
