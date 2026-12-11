/**
 * Run a renderer and swallow its failure: a tool's display is cosmetic, the result is not. Shared by
 * the live row (`compute-display`) and the compact fold (`activity-summary`), which wrap the same
 * third-party `present.*` functions.
 */
export function safe<T>(render: () => T): T | undefined {
  try {
    return render();
  } catch {
    return undefined;
  }
}
