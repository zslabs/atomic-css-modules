# Changelog

All notable changes to `@zslabs/stylelint-atomic-css-modules` are documented here.

## 0.2.0

- Add optional `conflicts: true` rule option to warn when two rules in the same CSS Module set overlapping properties to different values under the same pseudo and at-rule context (#9)
- Share `/* atomic: skip */` comment detection with `@zslabs/atomic-css-modules` `^0.5.0` (#9)

## 0.1.0

- Initial release: `atomic-css-modules/no-non-composable` rule
- Warns on non-composable selectors and shorthand/longhand conflicts
- `selectors` / `declarations` options (both default `true`)
- Honors `/* atomic: skip */` the same way as the Vite plugin
