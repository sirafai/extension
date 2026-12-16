// Re-export the shared flat ESLint config (ADR-0011). WXT's generated output
// (`.output/`, `.wxt/`) is already in the shared ignore list.
import siraf from '@siraf/eslint-config';

export default siraf;
