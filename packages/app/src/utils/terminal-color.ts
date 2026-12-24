/**
 * Whether the terminal preview may emit 24-bit color.
 *
 * Decided in the UI, not the host: over a remote env the terminal being drawn on is ours. `NO_COLOR`
 * is honoured by presence with a non-empty value, per no-color.org.
 */
export function terminalColorEnabled(): boolean {
  if (typeof process === "undefined") return true;
  const value = process.env?.NO_COLOR;
  return value === undefined || value === "";
}
