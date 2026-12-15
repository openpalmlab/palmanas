// Module resolve hook for child processes in the log tests: the sources import
// "./x.js" (NodeNext style) while the files on disk are "./x.ts". Node runs the
// .ts files itself with --experimental-transform-types.
export async function resolve(specifier, context, next) {
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js")) {
    try {
      return await next(specifier, context);
    } catch {
      return next(`${specifier.slice(0, -3)}.ts`, context);
    }
  }
  return next(specifier, context);
}
