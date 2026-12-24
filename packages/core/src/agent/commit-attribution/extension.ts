/**
 * Built-in commit-attribution extension — the trailer every commit this agent creates carries.
 *
 * A commit made by an agent is indistinguishable from one a human typed, so the convention other
 * agent tools ship (a generated-with line plus a `Co-Authored-By` trailer) has to be stated
 * somewhere the model always reads. It lives here rather than in `buildDefaultSystemPrompt` for two
 * reasons: it is product policy a host may want off (`commitAttribution: false`), and it shows up in
 * the extensions panel (Ctrl+Y) beside the other built-ins, which is where a user looks when the
 * trailer is missing or unwanted.
 *
 * Deliberately a context provider and nothing else:
 *
 * - **Not a tool** — appending a trailer is not a decision the model should spend a call on.
 * - **Not an interceptor on `run_command`** — rewriting a `git commit` invocation means parsing a
 *   shell command line and re-quoting its message (`-m`, `-F`, heredocs, `--amend`), and a bug there
 *   edits a commit message the user wrote. Telling the model the convention is bounded risk; a
 *   rewriter is not.
 * - **Not the base prompt** — that text is frozen for prompt caching and shared by every host,
 *   including ones that do not want attribution on their commits.
 *
 * The section is a constant, so turn-context admission injects it once and then suppresses it by
 * content hash: it costs one block on the first turn and nothing until a compaction cuts it away.
 */

import { BUILTIN_EXTENSION_ORDER } from "../dispatch-order.js";
import { BUILTIN_EXTENSION_IDS } from "../extension/builtin-ids.js";

import type { ExtensionAPI } from "../extension/types.js";

/**
 * The trailer every commit this agent creates carries, verbatim.
 *
 * One exported string, so a wording change is a single edit and the validator can assert the exact
 * bytes the model is told to produce (a link that drifted by one character is a broken convention,
 * not a cosmetic diff).
 */
export const COMMIT_ATTRIBUTION_TRAILER = [
  "🤖 Generated with [Codent](https://github.com/MrWangJustToDo/Codent)",
  "",
  "Co-Authored-By: Codent <noreply@codent.dev>",
].join("\n");

/** The built-in's id: names the turn-context section, the UI slots and the enable/disable entry. */
export const COMMIT_ATTRIBUTION_EXTENSION_ID = BUILTIN_EXTENSION_IDS.commitAttribution;

/**
 * The turn-context section: the convention, the exact trailer, and one worked `-m` example.
 *
 * The example is not decoration — `git commit -m "<subject>" -m "<line>"` joins the paragraphs with
 * a blank line, so two `-m` flags produce the trailer exactly as written. Without it the model
 * tends to flatten the two lines into one paragraph (the `Co-Authored-By` parse then swallows the
 * generated-with line, and no client shows the attribution).
 */
export function buildCommitAttributionSection(trailer: string = COMMIT_ATTRIBUTION_TRAILER): string {
  return [
    "<commit_attribution>",
    "Every commit you create ends with this trailer, after a blank line:",
    "",
    trailer,
    "",
    "Copy it verbatim — the icon, the link, the blank line and the `Co-Authored-By:` line — and keep",
    "it on every commit you make in this session, follow-ups included. It is also the default: skip",
    "it only when the user explicitly asks for a commit without attribution.",
    "",
    "Write it with one `-m` flag per trailer line — subject, generated-with line, `Co-Authored-By:`",
    "line. Git joins `-m` blocks with a blank line, so the paragraph break comes out right without a",
    "heredoc.",
    "</commit_attribution>",
  ].join("\n");
}

/** Create the built-in commit-attribution extension. */
export function createCommitAttributionExtension(): ExtensionAPI {
  return {
    id: COMMIT_ATTRIBUTION_EXTENSION_ID,
    // Built-ins are the baseline: they run first in interceptor/transformer chains and lose a
    // same-name tool to a user extension. Loading last must not mean "runs last, wins".
    order: BUILTIN_EXTENSION_ORDER,
    name: "Commit attribution",
    version: "1.0.0",
    description:
      "Commit convention: every commit the agent creates ends with the Codent trailer (Generated with Codent + Co-Authored-By)",
    activate(ctx) {
      ctx.registerContextProvider({
        content: () => buildCommitAttributionSection(),
        // Named, because the failure it explains is silent: a commit that quietly lost its trailer
        // looks like the extension misbehaving, so say that it is off instead.
        disabledContent: () => "Commit attribution is disabled — commits carry no Codent trailer in this session.",
      });
    },
  };
}
