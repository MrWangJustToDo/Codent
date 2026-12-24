/**
 * Built-in Skills extension — exposes SKILL.md domain knowledge to the agent.
 *
 * Provides:
 * - `list_skills` tool: list available skills (name + description)
 * - `load_skill` tool: load the full SKILL.md content for a skill
 * - Turn-context injection of the available-skills index into its own `<ctx kind=codent-skills>` section
 *   (progressive disclosure: only names + descriptions are always visible; the
 *   full body is loaded on demand via `load_skill`).
 *
 * Skills are discovered from the directories passed to the injected
 * `SkillRegistry` (see `getDefaultSkillDirs`). The extension registers no
 * scripts/assets; skill content may reference relative paths resolved by the
 * agent's own fs tools.
 *
 * Runtime-agnostic: all I/O goes through the injected `SkillRegistry`, which
 * uses the global CoreEnv (`getEnv()`).
 */

import { DISCOVERY_TOOL_NAME } from "@tanstack/ai";

import { utf8ByteLength } from "../../utils/bytes.js";
import { truncateText } from "../../utils/text-truncation.js";
import { BUILTIN_EXTENSION_ORDER } from "../dispatch-order.js";
import { BUILTIN_EXTENSION_IDS } from "../extension/builtin-ids.js";
import { BUILTIN_TOOL_NAMES } from "../tools/catalog/tool-names.js";
import { isProjectedModelContent } from "../tools/runtime/projected-model-content.js";

import type { SkillRegistry } from "./skill-registry.js";
import type { ExtensionAPI, ExtensionContext } from "../extension/types.js";

// ============================================================================
// Config
// ============================================================================

/** Fine-grained configuration for the built-in skills extension. */
export interface SkillsExtensionConfig {
  /**
   * Disable the on-demand tools (list_skills/load_skill) and only inject the
   * index into turn context. Default: false (tools registered).
   */
  toolsDisabled?: boolean;
  /**
   * Disable injecting the skills index into turn context. Default: false
   * (index injected when skills exist).
   */
  indexDisabled?: boolean;
  /**
   * Drop the built-in skills (e.g. `write-extension`) while keeping skills loaded
   * from directories. Default: false (built-ins registered).
   */
  builtinsDisabled?: boolean;
}

// ============================================================================
// Extension factory
// ============================================================================

export interface CreateSkillsExtensionOptions {
  /** Pre-loaded skill registry (created + populated by the agent factory). */
  skillRegistry: SkillRegistry;
  /** Fine-grained config. */
  config?: SkillsExtensionConfig;
}

/** How many skill lines the `<skills>` index lists before summarizing the rest. */
export const SKILL_INDEX_MAX_LINES = 50;
/** Byte budget for the whole block (CJK descriptions cost 3 bytes per character). */
export const SKILL_INDEX_MAX_BYTES = 12 * 1024;
/** Per-description cap, so one enormous SKILL.md description cannot dominate the index. */
export const SKILL_DESCRIPTION_MAX_CHARS = 160;

/**
 * Render the `<skills>` index.
 *
 * Bounded on purpose. It is injected into EVERY turn and is admitted by content hash, so an
 * unbounded index (300 skills ≈ 9k tokens, or one 20KB description) sits in the context for the whole
 * session. The header explains how to load one; the omitted tail is reachable through `list_skills`,
 * which is the lazy tool this index already advertises.
 */
export function buildSkillsIndexContent(
  skills: readonly { name: string; description: string; source: string }[],
  options: { toolsEnabled?: boolean } = {}
): string {
  if (skills.length === 0) {
    // Section admission is hash-based and has no retraction: returning `undefined` left the PREVIOUS
    // index block in the wire forever, and the model kept calling `load_skill` for skills that were no
    // longer visible. A stable sentinel supersedes it once.
    return "<skills>No skills are currently available.</skills>";
  }

  const toolsEnabled = options.toolsEnabled !== false;
  const header = toolsEnabled
    ? [
        "<skills>",
        "Use `load_skill` to load any of these skills when relevant to the user's task.",
        "The index lists name + description summaries only — do not infer or follow a skill's instructions until its full content has been loaded via `load_skill`.",
        `list_skills is a lazy tool — discover it via ${DISCOVERY_TOOL_NAME} before calling.`,
        "",
      ]
    : [
        "<skills>",
        "The index lists available skills (name + description summaries only). Skill loading tools are disabled in this session.",
        "",
      ];
  // The footer and the closing tag are part of the payload, so they are reserved BEFORE the first
  // skill line is admitted — otherwise a "12 KB" budget emitted slightly more than 12 KB.
  const omittedFooter = toolsEnabled
    ? "… +9999 more (list_skills shows the rest)\n</skills>"
    : "… +9999 more\n</skills>";
  const FOOTER_RESERVE_BYTES = utf8ByteLength(omittedFooter);
  let used = utf8ByteLength(header.join("\n")) + FOOTER_RESERVE_BYTES;
  const lines: string[] = [];
  let omitted = 0;
  for (const skill of skills) {
    const description = truncateText(skill.description, SKILL_DESCRIPTION_MAX_CHARS);
    const line = `- ${skill.name} (${skill.source}): ${description}`;
    const cost = utf8ByteLength(line) + 1;
    if (lines.length >= SKILL_INDEX_MAX_LINES || used + cost > SKILL_INDEX_MAX_BYTES) {
      // Keep counting: the marker names how many were left out.
      omitted += 1;
      continue;
    }
    lines.push(line);
    used += cost;
  }
  if (omitted > 0) {
    lines.push(toolsEnabled ? `… +${omitted} more (list_skills shows the rest)` : `… +${omitted} more`);
  }
  return [...header, ...lines, "</skills>"].join("\n");
}

/** Create the built-in Skills extension. */
export function createSkillsExtension(options: CreateSkillsExtensionOptions): ExtensionAPI {
  const { skillRegistry, config } = options;
  return {
    id: BUILTIN_EXTENSION_IDS.skills,
    // Built-ins are the baseline: they run first in interceptor/transformer chains and lose a
    // same-name tool to a user extension. Loading last must not mean "runs last, wins".
    order: BUILTIN_EXTENSION_ORDER,
    name: "Skills",
    version: "1.0.0",
    description:
      "SKILL.md domain knowledge: list_skills/load_skill tools + available-skills index injected into turn context",
    async activate(ctx) {
      await activateSkills(ctx, skillRegistry, config);
    },
  };
}

async function activateSkills(
  ctx: ExtensionContext,
  skillRegistry: SkillRegistry,
  config?: SkillsExtensionConfig
): Promise<void> {
  const z = ctx.z;

  // Built-ins never appear when disabled. Filtering here (rather than at the
  // registry) keeps `/skill`, the index, and list_skills consistent — a disabled
  // built-in must not be loadable by name either.
  const visibleSkills = () =>
    skillRegistry.list().filter((s) => config?.builtinsDisabled !== true || s.source !== "builtin");
  const visibleNames = () => visibleSkills().map((s) => s.name);

  if (config?.toolsDisabled !== true) {
    ctx.registerTool({
      name: BUILTIN_TOOL_NAMES.listSkills,
      present: { category: "searches" as const },
      // Lazy: the <skills> index in turn context already carries name + source +
      // description for every skill, so the eager schema was ~396 bytes of prompt
      // per turn restating what the model can already read. It was never called
      // across 195 root runs. Both the index (below) and the description name
      // DISCOVERY_TOOL_NAME, so nothing has to guess how to reach it.
      lazy: true,
      description: `List available skills (name + brief description).

Prefer the <skills> index already in the turn context. Call this only to refresh the list.
Then use load_skill to load the full content of a specific skill.

This is a lazy tool: discover it via ${DISCOVERY_TOOL_NAME} before calling.`,
      inputSchema: z.object({}),
      outputSchema: z.object({
        skills: z.array(z.object({ name: z.string(), description: z.string(), source: z.string() })),
        count: z.number(),
      }),
      execute: async () => {
        const skills = visibleSkills().map((s) => ({ name: s.name, description: s.description, source: s.source }));
        return {
          skills,
          count: skills.length,
        };
      },
      // Only send skills to the LLM — count is derived, avoid extra tokens.
      toModelOutput({ output }) {
        if (isProjectedModelContent(output)) return output;
        const { skills } = output as { skills?: Array<{ name: string; description: string; source: string }> };
        const lines = skills?.map((s) => `- ${s.name} (${s.source}): ${s.description}`) ?? [];
        return `Available skills:\n${lines.join("\n")}`;
      },
    });

    ctx.registerTool({
      name: BUILTIN_TOOL_NAMES.loadSkill,
      present: { category: "reads" as const },
      description: `Load the full content of a skill by name.

Use this after list_skills (or the <skills> index) to load specific domain knowledge.
The skill content will be returned wrapped in <skill name="..."> tags.

Skills contain specialized instructions, workflows, or domain expertise
that help you complete specific types of tasks.`,
      inputSchema: z.object({
        name: z.string().describe("The name of the skill to load"),
      }),
      outputSchema: z.object({
        name: z.string(),
        content: z.string(),
      }),
      execute: async (input) => {
        const { name } = (input ?? {}) as { name?: string };
        const skill = skillRegistry.get(String(name));
        if (!skill || (config?.builtinsDisabled === true && skill.source === "builtin")) {
          const available = visibleNames();
          const availableList =
            available.length > 0 ? `Available skills: ${available.join(", ")}` : "No skills are currently loaded.";
          throw new Error(`Unknown skill '${String(name)}'. ${availableList}`);
        }
        const content = `<skill name="${skill.name}">\n${skill.body}\n</skill>`;
        return { name: skill.name, content };
      },
      // Only send content to the LLM — name is echoed in the input.
      toModelOutput({ output }) {
        if (isProjectedModelContent(output)) return output;
        return (output as { content: string }).content;
      },
    });
  }

  // Inject the available-skills index into per-turn context (progressive disclosure).
  if (config?.indexDisabled !== true) {
    const toolsEnabled = config?.toolsDisabled !== true;
    ctx.registerContextProvider({
      content: () => buildSkillsIndexContent(visibleSkills(), { toolsEnabled }),
      disabledContent: () =>
        "Skills extension is disabled — list_skills/load_skill tools and the available-skills index injected into turn context are unavailable.",
    });
  }

  // `/skill <name>` — load a skill by expanding its full body into the session as a
  // user message, driving the agent to act on the skill (opencode-style command).
  ctx.registerCommand({
    name: "skill",
    description: "Load a skill and let the agent act on it: /skill <name>. With no name, lists available skills.",
    getOptions: () =>
      visibleSkills().map((s) => ({
        label: s.name,
        value: s.name,
        description: s.description,
      })),
    execute: async (args) => {
      const name = args[0]?.trim();
      if (!name) {
        const available = visibleNames();
        return available.length > 0 ? `Available skills: ${available.join(", ")}` : "No skills are currently loaded.";
      }
      const skill = skillRegistry.get(name);
      if (!skill || (config?.builtinsDisabled === true && skill.source === "builtin")) {
        const available = visibleNames();
        const availableList =
          available.length > 0 ? `Available skills: ${available.join(", ")}` : "No skills are currently loaded.";
        return `Unknown skill '${name}'. ${availableList}`;
      }
      return `Loaded skill '${skill.name}'. Agent will now act on it.`;
    },
    // Inject the full skill body into the session so the agent sees the
    // workflow and acts on it (matches opencode's skill-as-command template).
    // Any text appended after /skill <name> is merged into the injected message
    // so the user can specify what they want done with the skill.
    injectMessage: async (args) => {
      const name = args[0]?.trim();
      if (!name) return undefined;
      const skill = skillRegistry.get(name);
      if (!skill || (config?.builtinsDisabled === true && skill.source === "builtin")) return undefined;
      const followup = args.slice(1).join(" ").trim();
      const body = `<skill name="${skill.name}">\n${skill.body}\n</skill>`;
      if (!followup) return body;
      return `${body}\n\nUser request with this skill:\n${followup}`;
    },
  });

  // No `ctx.logger.info("Skills extension activated …")` here: `session:skill` already carries
  // the count and the names, and the duplicate row was the one that survived at info level.
}
