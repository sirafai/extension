// @siraf/eslint-config — shared flat ESLint config (ESM).
//
// Consumers re-export this from their own `eslint.config.js`:
//
//   import siraf from '@siraf/eslint-config';
//   export default siraf;
//
// It bundles typescript-eslint's recommended rules plus the import-boundary
// structure mandated by ADR-0011 (Bun + Turborepo monorepo, package boundaries).

import tseslint from 'typescript-eslint';
import boundaries from 'eslint-plugin-boundaries';
import { plugin as shadcn } from '@shadcn/lint';

// ---------------------------------------------------------------------------
// ADR-0011 import boundaries.
//
//   packages/db       → Node-only   (better-sqlite3, node:* builtins, fs…)
//   packages/adapters → browser-only (MV3 / DOM, no Node builtins)
//
// These two packages DO NOT EXIST YET (separate issues). The element + rule
// structure is defined now so it is ready the moment they land — a bad import
// must fail CI. Until those directories exist, no files match the element
// patterns below, so every rule here is a clean no-op.
// ---------------------------------------------------------------------------

/** eslint-plugin-boundaries element definitions, keyed by directory. */
const boundaryElements = [
  { type: 'db', pattern: 'packages/db/**/*', mode: 'full' },
  { type: 'adapters', pattern: 'packages/adapters/**/*', mode: 'full' },
];

/**
 * Cross-package rules. `default: 'allow'` keeps unrelated packages untouched;
 * we only forbid the two runtime-crossing imports the ADR calls out.
 */
const boundaryRules = {
  default: 'allow',
  rules: [
    {
      from: ['adapters'],
      disallow: ['db'],
      message:
        'packages/adapters is browser-only and must not import the Node-only packages/db (ADR-0011).',
    },
    {
      from: ['db'],
      disallow: ['adapters'],
      message:
        'packages/db is Node-only and must not import the browser-only packages/adapters (ADR-0011).',
    },
  ],
};

// Desktop-style PROCESS boundary (ADR-0024 / ADR-0025 / ADR-0031): the processes
// that must hold NO database connection — the sandboxed renderer and the worker —
// must not import the Node-only DB layer. `main` is the sole writer.
const NO_DB_IMPORTS = {
  paths: [
    {
      name: '@siraf/db',
      message:
        '@siraf/db is Node-only; `main` owns the single writer (ADR-0024/0025). The renderer reaches it via the typed bridge; the worker returns results to main, which writes.',
    },
    { name: 'better-sqlite3', message: 'Only `main` may open the database (ADR-0024).' },
  ],
  patterns: [{ group: ['@siraf/db/*'], message: '@siraf/db is Node-only (ADR-0024/0025).' }],
};

export default tseslint.config(
  // Never lint build output, deps, or generated bundles.
  {
    ignores: [
      '**/dist/**',
      '**/build/**',
      '**/out/**',
      '**/.next/**',
      '**/.output/**',
      '**/.wxt/**',
      '**/.turbo/**',
      '**/coverage/**',
      '**/node_modules/**',
    ],
  },

  // Base TypeScript rules (non-type-checked: portable across packages without
  // requiring a per-package typed-lint project).
  ...tseslint.configs.recommended,

  // `_`-prefixed bindings are the conventional signal for "destructured only to
  // omit it" — the idiom used to strip props before spreading the rest. Without
  // this, every such omission is reported as an unused variable.
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          args: 'after-used',
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
          destructuredArrayIgnorePattern: '^_',
          ignoreRestSiblings: true,
        },
      ],
    },
  },

  // @shadcn/lint — REGISTERED, NOT ENABLED. The plugin is available to every
  // package that spreads this config, and no `shadcn/*` rule is on: which
  // rules, and what each allows, is a design-system decision, made here or in a
  // package's own eslint.config.
  //
  // No `settings.shadcn`. eslint runs from each package's own directory, and the
  // plugin reads THAT package's `components.json` for its UI alias and theme —
  // desktop's already points at @siraf/ui, and each app keeps its own theme. The
  // TSX parser is typescript-eslint's, set by the recommended config above.
  {
    plugins: { shadcn },
  },

  // ADR-0011 boundary scaffolding.
  {
    plugins: { boundaries },
    settings: {
      'boundaries/elements': boundaryElements,
    },
    rules: {
      // Cross-package runtime boundary (db ↮ adapters). Activates once those
      // packages exist; a no-op against today's config-only graph.
      'boundaries/element-types': ['error', boundaryRules],
    },
  },

  // Reinforce "browser-only" for packages/adapters: forbid Node builtins.
  // Scoped to a directory that does not exist yet → no-op until it does.
  {
    files: ['packages/adapters/**/*.{ts,tsx,js,jsx,mjs,cjs}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*'],
              message:
                'packages/adapters is browser-only and must not import Node builtins (ADR-0011).',
            },
          ],
        },
      ],
    },
  },

  // The renderer/worker process boundary (ADR-0024 / ADR-0025 / ADR-0031). Globs
  // are intentionally generic — **/renderer, **/worker — so they match when
  // eslint runs inside a consuming package (file paths are package-relative) AND
  // cover any app that grows the same split, not just apps/desktop. No-op in
  // packages without those directories.
  {
    files: ['**/worker/**/*.{ts,tsx,js,jsx}'],
    rules: { 'no-restricted-imports': ['error', NO_DB_IMPORTS] },
  },
  {
    files: ['**/renderer/**/*.{ts,tsx,js,jsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: NO_DB_IMPORTS.paths,
          patterns: [
            ...NO_DB_IMPORTS.patterns,
            {
              group: ['node:*'],
              message:
                'The sandboxed renderer must not import Node builtins; reach `main` via the typed bridge (ADR-0031).',
            },
            {
              // ADR-0046: a component folder's internals are private —
              // everyone else imports from the folder root. Matched on depth,
              // with a named exception per sub-group (see below).
              group: [
                '@/components/*/*/*',
                '@/components/*/*/*/**',
                // A sub-group's folder roots are one level deeper and public:
                // each re-opens its own roots, then closes what is inside them
                // (gitignore semantics — later patterns win).
                //
                // Named, not wildcarded: `*/*/*` cannot tell the root
                // `layout/sidebar/AppSidebar` from the internal
                // `layout/MainLayout/constants`, and the matcher is blind to
                // the case that separates them.
                '!@/components/layout/sidebar/*',
                '@/components/layout/sidebar/*/*',
                '@/components/layout/sidebar/*/*/**',
                '!@/components/layout/dialogs/*',
                '@/components/layout/dialogs/*/*',
                '@/components/layout/dialogs/*/*/**',
                '@/pages/*/*',
                '@/pages/*/*/**',
                // `src/shell/` follows the same shape, so it gets the same
                // privacy: `@/shell` is its only public entry.
                '@/shell/*',
                '@/shell/*/**',
              ],
              message:
                'Component folder internals are private (ADR-0046) — import the component from its folder root.',
            },
            {
              // Same rule across the package boundary: a folder-per-component
              // in @siraf/ui exposes only its root (`.../components/sidebar`),
              // never a file inside it (`.../components/sidebar/core`).
              group: ['@siraf/ui/components/*/*'],
              message:
                'Component folder internals are private (ADR-0046) — import the component from its folder root (e.g. @siraf/ui/components/sidebar).',
            },
          ],
        },
      ],
    },
  },
  {
    // Direction discipline for utility classes (ADR-0010 / ADR-0041). The S3
    // stylelint guard only lints authored .css, so it is blind to physical
    // Tailwind utilities in JSX `className` strings. Ban them here so the whole
    // UI stays RTL-correct by construction: use logical variants (ps/pe, ms/me,
    // start/end, text-start/text-end, rounded-s/e, border-s/e) instead of
    // pl/pr, ml/mr, text-left/right, rounded-l/r, border-l/r.
    //
    // Scoped to ALL JSX, not `**/renderer/**`. It sat inside the renderer block
    // until the web property landed, which meant apps/web — the one surface
    // authored fresh, and the one ADR-0043 calls "English first, RTL-ready" —
    // was never covered by it. Every JSX surface is a direction surface.
    files: ['**/*.{tsx,jsx}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            // `(\\d|\\[|auto|px|full)` — not just `\\d`: the arbitrary form
            // (`pl-[6px]`, `pr-[var(--x)]`) and the keyword forms slipped
            // through a digit-only match and shipped un-de-physicalized.
            "Literal[value=/\\b(pl|pr|ml|mr)-(\\d|\\[|auto|px|full)|\\b(rounded|border)-[lr]\\b|\\b(rounded|border)-[lr]-|\\btext-(left|right)\\b|\\b(left|right)-(\\d|\\[)/]",
          message:
            'Use logical Tailwind utilities (ps/pe, ms/me, start/end, text-start/text-end, rounded-s/e, border-s/e), not physical left/right (ADR-0010/0041).',
        },
      ],
    },
  },
);
