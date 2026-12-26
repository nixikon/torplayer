import js from '@eslint/js'
import globals from 'globals'

const sharedRules = {
  'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
  'no-empty': ['error', { allowEmptyCatch: true }],
  'no-control-regex': 'off',
  'no-prototype-builtins': 'off',
  'no-useless-escape': 'error'
}

export default [
  {
    ignores: [
      'node_modules/**',
      'runtime/**',
      'helper/node_modules/**',
      'helper/test/tmp/**',
      'dist/**',
      'desktop/node_modules/**',
      'desktop/dist/**',
      'desktop/resources/**',
      'desktop/.build-tmp/**'
    ]
  },
  js.configs.recommended,
  {
    files: ['**/*.js', '**/*.cjs', '**/*.mjs'],
    rules: sharedRules
  },
  {
    // Helper and its tests: Node.js ES modules.
    files: ['helper/**/*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: { ...globals.node }
    }
  },
  {
    // Player page code runs in the browser as a classic script served by the helper.
    files: ['helper/src/player/player.js'],
    languageOptions: {
      globals: { ...globals.browser }
    }
  },
  {
    // Build/setup scripts: Node.js CommonJS.
    files: ['scripts/**/*.cjs'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'commonjs',
      globals: { ...globals.node }
    }
  },
  {
    // Desktop Electron main process, preloads, build scripts and tests.
    // Preloads run in the renderer process with DOM APIs and require('electron').
    files: ['desktop/src/*.js', 'desktop/scripts/**/*.cjs', 'desktop/test/**/*.js', 'desktop/test/**/*.cjs'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'commonjs',
      globals: { ...globals.node, ...globals.browser }
    }
  },
  {
    // Desktop main window renderer: classic browser script with a preload bridge.
    files: ['desktop/src/renderer/*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'commonjs',
      globals: { ...globals.browser }
    }
  },
  {
    files: ['eslint.config.mjs'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: { ...globals.node }
    }
  }
]
