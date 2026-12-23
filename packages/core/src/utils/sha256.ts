/**
 * Compute SHA-256 hex digest of a string's UTF-8 bytes.
 * Uses the Web Crypto API (available in Node.js 19+, browsers, Deno, Bun).
 */
export async function sha256Stable(data: string): Promise<string> {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(data);
  const hashBuffer = await crypto.subtle.digest("SHA-256", bytes);
  const hashArray = new Uint8Array(hashBuffer);
  return Array.from(hashArray, (b) => b.toString(16).padStart(2, "0")).join("");
}
