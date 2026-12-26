import { isRecord } from "../../utils/is-record.js";

export interface ImageEndpointConfig {
  id: string;
  name?: string;
  provider: "openai";
  model: string;
  baseURL: string;
  apiKey: string;
}

/** Field ownership shared by form rendering and raw-document patch validation. */
export const IMAGE_ENDPOINT_FIELDS = [
  "id",
  "name",
  "provider",
  "model",
  "baseURL",
  "apiKey",
] as const satisfies readonly (keyof ImageEndpointConfig)[];

export interface ImageModelsConfigBlock {
  entries: unknown[];
  active?: unknown;
  [key: string]: unknown;
}

/** Image catalog shape is owned here, independently of the chat ModelsConfig schema. */
export function isImageModelsConfigBlock(value: unknown): value is ImageModelsConfigBlock {
  return isRecord(value) && Array.isArray(value.entries);
}

export function safeImageEndpointId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value) && value !== "off";
}

function safeText(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !/\p{Cc}/u.test(value);
}

function baseURL(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) return;
    // A local HTTP gateway may be keyless; never send configured credentials to a remote HTTP URL.
    if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return;
    return url.href.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

/** Validate one endpoint without echoing input in errors; shared by file loading and editing.
 * @example const result = validateImageEndpoint({ id: "local", provider: "openai", model: "image", baseURL: "http://localhost:8080/v1", apiKey: "" });
 */
export function validateImageEndpoint(
  raw: unknown
): { ok: true; value: ImageEndpointConfig } | { ok: false; field: keyof ImageEndpointConfig; error: string } {
  const invalid = (field: keyof ImageEndpointConfig, error: string) => ({ ok: false as const, field, error });
  if (!isRecord(raw) || !safeImageEndpointId(raw.id))
    return invalid("id", "Use a safe, nonempty endpoint ID other than off.");
  if (raw.provider !== "openai") return invalid("provider", "Choose the supported openai image provider.");
  const url = baseURL(raw.baseURL);
  if (!url)
    return invalid("baseURL", "Use HTTPS or a localhost HTTP gateway without URL credentials, query, or fragment.");
  if (!safeText(raw.model)) return invalid("model", "Enter a nonempty model without control characters.");
  if (typeof raw.apiKey !== "string" || /\p{Cc}/u.test(raw.apiKey) || (raw.apiKey !== "" && !raw.apiKey.trim()))
    return invalid("apiKey", "Enter a valid key or explicitly choose a keyless gateway.");
  if (raw.name !== undefined && !safeText(raw.name)) return invalid("name", "Enter a nonempty name or leave it unset.");
  return {
    ok: true,
    value: {
      id: raw.id,
      provider: "openai",
      model: raw.model.trim(),
      baseURL: url,
      apiKey: raw.apiKey.trim(),
      ...(raw.name !== undefined ? { name: raw.name.trim() } : {}),
    },
  };
}
