import tseslint from 'typescript-eslint';

export default [{
  files: ['packages/*/src/**/*.{ts,tsx}'],
  languageOptions: {
    parser: tseslint.parser,
    parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
  },
  plugins: { '@typescript-eslint': tseslint.plugin },
  linterOptions: { reportUnusedDisableDirectives: 'error' },
  rules: {
    '@typescript-eslint/no-floating-promises': 'error',
    '@typescript-eslint/no-unused-vars': ['error', {
      args: 'all', argsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_',
      destructuredArrayIgnorePattern: '^_', ignoreRestSiblings: true,
    }],
    'no-async-promise-executor': 'error',
    'no-unreachable': 'error',
    'no-dupe-keys': 'error',
    'no-fallthrough': 'error',
  },
}];
