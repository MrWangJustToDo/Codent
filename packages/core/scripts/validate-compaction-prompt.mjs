/**
 * Validates compaction prompt language-consistency and template invariants.
 *
 * Guards the compaction prompt upgrade: every summarizer-facing prompt must
 * instruct the model to respond in the same language as the conversation, and
 * the core template structure (<previous-summary>, ## Goal, segment rules)
 * must survive future edits. Also guards `stripCompactionSummaryPreamble`: a
 * summarizer answer that narrates before the template (the Responses
 * `commentary` item, or plain prose) must open the checkpoint at the template.
 *
 * Run: pnpm --filter @codent/core run validate:compaction-prompt
 */

import assert from "node:assert/strict";

import {
  buildCompactionPrompt,
  COMPACTION_PROMPT,
  COMPACTION_SYSTEM_PROMPT,
  stripCompactionSummaryPreamble,
  TURN_PREFIX_INSTRUCTION,
  UPDATE_COMPACTION_PROMPT,
} from "../dist/dev.mjs";

// Every summarizer-facing prompt must keep the conversation's language.
{
  const languageRule = /same language as the conversation/;
  assert.match(COMPACTION_SYSTEM_PROMPT, languageRule);
  assert.match(COMPACTION_PROMPT, languageRule);
  assert.match(UPDATE_COMPACTION_PROMPT, languageRule);
  assert.match(TURN_PREFIX_INSTRUCTION, languageRule);
}

// Template invariants must survive future edits.
{
  const basic = buildCompactionPrompt();
  assert.match(basic, /## Goal/);
  assert.match(basic, /## Instructions/);
  assert.match(basic, /## Discoveries/);
  assert.match(basic, /## Relevant files \/ directories/);
  assert.doesNotMatch(basic, /<previous-summary>/);

  const update = buildCompactionPrompt({
    existingSummary: "## Goal\n\nShip it\n\n## Compact archives\n\n- `.agents/transcripts/ses/compact-1.md`",
  });
  assert.match(update, /<previous-summary>/);
  assert.match(update, /## Goal/);
  assert.match(update, /UPDATE "Accomplished"/);
  assert.match(update, /UPDATE "Blocked"/);
  assert.doesNotMatch(
    update,
    /UPDATE the Progress section|"In Progress"|"Next Steps"/,
    "the update instructions name sections from the template, not a stale template's"
  );
  // Archive lists are stripped from <previous-summary> (instruction text may still mention the section name).
  const prevBlock = update.match(/<previous-summary>\n([\s\S]*?)\n<\/previous-summary>/)?.[1] ?? "";
  assert.match(prevBlock, /## Goal/);
  assert.doesNotMatch(prevBlock, /## Compact archives/);

  const stillInContext = buildCompactionPrompt({ hasStillInContext: true });
  assert.match(stillInContext, /<still_in_context>/);
  assert.match(stillInContext, /Do NOT restate/);
}

// A summarizer answer that narrates before the template (a Responses `commentary` item, or plain
// prose) must open the checkpoint at the template instead of at the narration.
{
  const template = "---\n## Goal\n\n- 完成修复\n\n## Instructions\n\n- 使用中文\n";
  assert.equal(stripCompactionSummaryPreamble(template), template);

  const narrated = `我继续按审查结果处理，先确认刚才的改动已落盘。\nto=read_file  code:\n{"path":"a.ts"}\n${template}`;
  const stripped = stripCompactionSummaryPreamble(narrated);
  assert.equal(stripped, template);
  assert.ok(!stripped.includes("to=read_file"));

  // The template may open at `## Goal` without the `---` rule, or at `## Original Request`.
  const headingOnly = "## Goal\n\n- 完成修复\n\n## Instructions\n\n- 使用中文\n";
  assert.equal(stripCompactionSummaryPreamble(`preamble line\n${headingOnly}`), headingOnly);
  const turnPrefix = "---\n## Original Request\n\n- 原请求\n\n## Early Progress\n\n- 已复现\n";
  assert.equal(stripCompactionSummaryPreamble(`narration\n\n${turnPrefix}`), turnPrefix);

  // Both fence types protect literal headings. A short fence or the other marker cannot close it.
  for (const [open, inner, close] of [
    ["```md", "", "```"],
    ["~~~md", "```\n", "~~~"],
    ["````md", "```\n", "````"],
    ["~~~~md", "~~~\n", "~~~~"],
    ["```md", "", "```  "],
    ["~~~md", "", "~~~\t"],
  ]) {
    const quoted = `关键约束：保留旧接口。\n${open}\n${inner}${headingOnly}${close}\n`;
    assert.equal(stripCompactionSummaryPreamble(quoted), quoted);
    assert.equal(stripCompactionSummaryPreamble(`${quoted}\n${template}`), template);
  }

  // A lone heading or unrelated preceding section may be real summary content, not narration.
  for (const ambiguous of [
    "关键约束：保留旧接口。\n## Goal\n\n- 完成修复\n",
    `## Constraints\n\n- 保留旧接口。\n\n${template}`,
    "关键约束：保留旧接口。\n## Goal\n\n- 完成修复\n\n## Other\n\n## Instructions\n",
    "关键约束：保留旧接口。\n    ## Goal\n    ## Instructions\n",
    "plain summary without a heading",
  ]) {
    assert.equal(stripCompactionSummaryPreamble(ambiguous), ambiguous);
  }
}

console.log("compaction-prompt validation passed");
