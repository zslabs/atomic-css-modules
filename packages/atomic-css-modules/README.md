# @zslabs/atomic-css-modules

Extracts repeated CSS Modules declarations into shared atomic classes via `composes`.

## Requirements

- **Node.js** `>=20.17` or `>=22.5` (uses `path.matchesGlob`)
- **CSS Modules** source (`.module.css`)
- **Vite** `^8` when using the Vite plugin (`vite` is an optional peer)
- **webpack** `^5` with `css-loader` `^7`, or **Rspack** `^2` with `css-loader` or native CSS, when using the webpack plugin (all optional peers)
- **PostCSS** `^8` when using the PostCSS plugin (optional peer). This is the Next.js integration, for Turbopack and for `next dev --webpack`

The core `processCssModules` API has no bundler dependency.

## Install

```sh
npm install @zslabs/atomic-css-modules
```

### Vite

```ts
import { defineConfig } from 'vite'
import { atomicCssModules } from '@zslabs/atomic-css-modules/vite'

export default defineConfig({
  plugins: [
    atomicCssModules({
      include: ['src/**/*.module.css'],
    }),
  ],
})
```

### webpack / Rspack

Add the plugin alongside your existing CSS setup. It injects its own loaders ahead of `css-loader`, so no extra rules are needed.

```js
import MiniCssExtractPlugin from 'mini-css-extract-plugin'
import { AtomicCssModulesWebpackPlugin } from '@zslabs/atomic-css-modules/webpack'

export default {
  module: {
    rules: [
      {
        test: /\.css$/,
        use: [MiniCssExtractPlugin.loader, 'css-loader'],
      },
    ],
  },
  plugins: [
    new MiniCssExtractPlugin(),
    new AtomicCssModulesWebpackPlugin({
      include: ['src/**/*.module.css'],
    }),
  ],
}
```

On Rspack, use `rspack.CssExtractRspackPlugin` with the same rule, or native CSS with the standard `{ test: /\.css$/, type: 'css/auto' }` rule and `experiments.css: true`.

CommonJS configs can `require('@zslabs/atomic-css-modules/webpack')` (the same `require` condition is available on `.`, `./vite`, and `./postcss`).

`.module.less`, `.module.scss`, `.module.sass`, and `.module.styl` work when the bundler already compiles them — set `include` to those globs. The plugin inserts its rewrite loader immediately before `less-loader`, `sass-loader`, or `stylus-loader`, so it atomizes compiled CSS without running the preprocessor twice. Pass `preprocess` only when you also want the initial disk scan to see compiled CSS.

Keep `css-loader`'s default `modules.auto` (or any setting that only scopes your included CSS Module suffixes). The shared registry is a plain `.css` file shipped with the package and must stay global. Each compilation emits a registry containing only atoms from the modules that compilation actually builds, and loader options include `plugin.cacheVersion` so persistent bundler caches invalidate automatically when options change.

### Next.js

Turbopack does not run webpack plugins, and it will not run a loader that rewrites stylesheets. Next.js does run `postcss.config.js` before Lightning CSS scopes `.module.css`, on Turbopack and on webpack. The PostCSS plugin is the integration.

```js
// postcss.config.js
import { atomicCssModulesPostcss } from '@zslabs/atomic-css-modules/postcss'

export default {
  plugins: [atomicCssModulesPostcss()],
}
```

Next.js loads `postcss.config.js` in Node. It bundles `postcss.config.mjs`, and that bundle cannot load the native `lightningcss` addon this plugin uses, so the config file has to be `postcss.config.js` and Node has to treat it as ESM (`"type": "module"`, or an app that already is). A CommonJS config that only names the package does not load it.

Put `@atomic-css-modules;` in the global CSS imported by the root layout. The plugin replaces that at-rule with the shared atom rules. App Router only allows global CSS from that layout, so the registry is not injected into components.

```css
@atomic-css-modules;

body {
  margin: 0;
}
```

`next dev` uses readable atom names. `next build` uses short hashes. Globs are relative to the directory where the PostCSS config is loaded (`root` overrides that).

### Options

| Option          | Default                         | Notes                                                                                                       |
| --------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `include`       | `**/*.module.css`               | Globs relative to the Vite root, webpack context, or PostCSS cwd (e.g. `**/*.module.less`)                  |
| `exclude`       | `**/node_modules/**`            |                                                                                                             |
| `debugNames`    | `true` in dev, `false` in build | Readable atoms (`color-red-a1b2c3`) vs short hashes                                                         |
| `report`        | `"summary"`                     | `"verbose"` lists each skipped selector; failures are always listed                                         |
| `preprocess`    | —                               | `(code, filePath) => string \| Promise<string>` before scan and uncompiled rewrite                          |
| `conflicts`     | `"allow"`                       | Same-file property overrides: `"allow"` hoists both, `"skip"` keeps both local, `"error"` fails the build   |
| `customAtRules` | —                               | Block-bodied custom at-rules passed to lightningcss; statement at-rules stay unknown to preserve semicolons |
| `strict`        | `false`                         | Leave broken files unchanged and report them; `true` fails the build                                        |

"Dev" means `vite serve`, webpack/Rspack in `development` mode, or `next dev`. Production watch keeps the short hashes.

## How it works

Matching declarations share one registry class. Single local classes are eligible, including simple pseudos and nested at-rules.

```css
.card {
  color: red;
  &:hover {
    color: blue;
  }
  @media (min-width: 600px) {
    padding: 16px;
  }
}
```

becomes:

```css
/* module */
.card {
  composes: bn89ziv jtnf3j g1h5a7 from global;
}
```

```css
/* registry */
.bn89ziv {
  color: red;
}

.jtnf3j:hover {
  color: #00f;
}

@media (width >= 600px) {
  .g1h5a7 {
    padding: 16px;
  }
}
```

Selector eligibility, shorthand/longhand rules, and non-goals: [GUIDE.md](./GUIDE.md).

## Skipping

Add `/* atomic: skip */` before a selector, or as the first comment in a rule block, to leave that rule alone. Use it when a declaration would atomize but sharing it would break cascade or you need the styles to stay on the local class.

The first build logs atom count, skip reasons, and source vs registry bytes.

## Caveats

- Only selectors that CSS Modules can `composes` are atomized (see the guide).
- Shorthand + longhand in the same rule skip those properties for that rule.
- Stick to CSS Modules local classes rather than stacking atomized classes to override the same property. For legacy codebases where multiple classes in one file override the same property on one element, set `conflicts: "skip"` (or `"error"`). Cross-file conflicts are not detected.
- `@keyframes` and `@counter-style` names defined in a module stay local so CSS Modules scoping does not desync from the global registry.
- `@custom-media`, `@property`, and `@layer` order statements from scanned modules (and their relative `@import`s) are copied into the registry.
- On small sheets, gzip/brotli often erase the atomic class win (many one-declaration rules compress worse than fewer larger ones). The payoff shows up when UI grows against a shared token surface: Modules CSS scales with components, the atom set scales with the design system.
- This is **0.x**: the supported surface below is stable within a minor when practical, but breaking changes may land before 1.0.

## Public API

**Supported**

- `@zslabs/atomic-css-modules/vite` — `atomicCssModules`, plugin option types, registry virtual module ids
- `@zslabs/atomic-css-modules/postcss` — `atomicCssModulesPostcss`, plugin option types
- `@zslabs/atomic-css-modules/webpack` — `AtomicCssModulesWebpackPlugin`, plugin option types, `REGISTRY_STUB_PATH`
- `@zslabs/atomic-css-modules` — `processCssModules`, `OverrideConflictError`, `ProcessOptions` / `ProcessResult` and related result types, `SKIP_REASONS` / report helpers, plus shared selector, shorthand, and skip-comment classifiers used by `@zslabs/stylelint-atomic-css-modules`

**Internal** (`@internal`, exported for advanced tooling and tests; may change without a major bump)

- `FileScanCache`, `scanFiles`, `rewriteFiles`, `buildRegistryCss`, `sortAtomsForRegistry`, `ensureUniqueAtomNames`, `syncScanAtomHashes`

```ts
import { processCssModules } from '@zslabs/atomic-css-modules'

const result = processCssModules([{ filePath: 'button.module.css', code }], {
  registryImportPath: './atomic-registry.css',
  composeFrom: 'file', // the bundler plugins use 'global'
  sourceMap: true,
})
```

## License

MIT
