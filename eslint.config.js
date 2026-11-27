import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  // .venv: the backend's Python environment, where a package such as coverage
  // ships its own browser scripts; linting them reports someone else's code.
  // Hidden folders: local tool state and worktrees, each a whole copy of the
  // repo, linted in their own checkout.
  globalIgnores(['dist', '.venv', 'backend/htmlcov', '.*/']),
  {
    files: ['**/*.{js,jsx,mjs}'],
    extends: [
      js.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      globals: globals.browser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
  },
  // Build scripts run under Node, not in the browser: without its globals
  // (process, console's Node half, URL from node:url) every one of them reads
  // as an undefined name, which is why scripts/*.mjs used to be left out of
  // lint altogether.
  {
    files: ['scripts/**/*.mjs', '*.config.js'],
    languageOptions: { globals: globals.node },
  },
])
