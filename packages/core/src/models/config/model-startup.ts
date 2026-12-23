import { resolveModelConnection, type ModelConnection, type ModelEnvOverrides } from "./model-connection.js";

/** Resolve the direct startup connection without carrying a credential to a different endpoint. */
export function resolveDirectStartupModel(
  flags: ModelEnvOverrides = {},
  entry?: ModelEnvOverrides & { models: readonly string[] },
  activeModel?: string,
  env?: ModelEnvOverrides
): ModelConnection {
  const model = flags.model?.trim() || activeModel?.trim() || entry?.models[0] || env?.model;
  const connection = resolveModelConnection({
    model,
    style: flags.style ?? entry?.style ?? env?.style,
    baseURL: flags.baseURL?.trim() || entry?.baseURL || env?.baseURL,
  });
  const matches = (candidate: ModelConnection) =>
    candidate.baseURL === connection.baseURL && candidate.style === connection.style;
  const fileMatches =
    entry &&
    matches(
      resolveModelConnection({
        style: entry.style ?? env?.style,
        baseURL: entry.baseURL ?? env?.baseURL,
      })
    );
  const envMatches = env && matches(resolveModelConnection(env));
  return {
    ...connection,
    apiKey: flags.apiKey ?? (fileMatches ? entry.apiKey : undefined) ?? (envMatches ? env.apiKey : undefined) ?? "",
  };
}
