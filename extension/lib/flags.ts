// The BUILD-TIME firewall (ADR-0035). `import.meta.env.MODE` is inlined by Vite to
// a string literal, so `EXPERIMENTAL` folds to `false` in the store build and
// every `if (EXPERIMENTAL) { … }` / gated dynamic import is dead-code-eliminated —
// the replay path is physically absent from the shipped bundle, not just disabled.
// Only `wxt build --mode experimental` flips this on.
export const EXPERIMENTAL = import.meta.env.MODE === 'experimental';
