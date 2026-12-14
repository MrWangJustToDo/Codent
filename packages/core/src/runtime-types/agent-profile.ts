/**
 * Shared agent-kind / UI-projection vocabulary.
 *
 * This is deliberately just ids and unions: there is no profile object or execution layer to
 * import. Toolset selection and log/task attribution share these names directly.
 */

/** Every agent run is one of these profiles. */
export const AGENT_PROFILE_IDS = ["root", "explore", "internal"] as const;
export type AgentProfileId = (typeof AGENT_PROFILE_IDS)[number];

/**
 * Toolset families the manager-side factory can assemble — the profile id IS the toolset, so a
 * caller cannot request a profile with a different toolset (the old `toolsetProfile` field made that
 * pair representable, then had to reject every disagreement).
 */
export type AgentToolsetProfile = AgentProfileId;
