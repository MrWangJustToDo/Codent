import { z } from "zod";

/** File search settings; shared with the chat config parser. Unknown keys stay in the raw document. */
export const searchConfigSchema = z.object({
  braveApiKey: z.string().optional(),
  exaApiKey: z.string().optional(),
  parallelApiKey: z.string().optional(),
  tavilyApiKey: z.string().optional(),
  provider: z.string().optional(),
  websearchProvider: z.string().optional(),
});

export type SearchConfigFields = z.infer<typeof searchConfigSchema>;
