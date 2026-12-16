/* Ambient types for CSS Modules, shared by every package that imports one.
 *
 * A `*.module.css` import returns the build-time map from the class names you
 * authored to their hashed, collision-proof output names. Bundlers understand
 * this natively; TypeScript needs to be told.
 *
 * Consumers pick it up by listing this file in their tsconfig `include`.
 */

declare module '*.module.css' {
  const classes: Readonly<Record<string, string>>;
  export default classes;
}
