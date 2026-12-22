/**
 * Validates subagent summary extraction (`extractAssistantText`): only text after
 * `begin_summary`, the last text-only step, the provider's `final_answer` phase, and the
 * thinking fallback.
 *
 * Streaming gating is not tested here: it lives in `AgentUIChannel.appendSummaryDelta`
 * (`summaryPhaseUnlocked`) and is exercised by `validate:agent-ui-channel`.
 *
 * Run: pnpm --filter @codent/core run validate:extract-assistant-text
 */

import assert from "node:assert/strict";

import { BEGIN_SUMMARY_TOOL_NAME, extractAssistantText } from "../dist/dev.mjs";

const summaryText = "## Final Summary\n\nThis is the comprehensive project summary the parent should see.";

const messages = [
  {
    id: "assistant-1",
    role: "assistant",
    parts: [
      { type: "text", content: "I'll start by exploring the project structure." },
      { type: "tool-call", id: "tc1", name: "read_file", arguments: "{}", state: "complete", output: "{}" },
      { type: "tool-result", toolCallId: "tc1", content: "hi", state: "complete" },
      {
        type: "tool-call",
        id: "tc-bs",
        name: BEGIN_SUMMARY_TOOL_NAME,
        arguments: "{}",
        state: "complete",
        output: "{}",
      },
      { type: "tool-result", toolCallId: "tc-bs", content: "{}", state: "complete" },
      { type: "text", content: summaryText },
    ],
  },
];

const summary = extractAssistantText(messages);
assert.ok(summary.includes("## Final Summary"));
assert.ok(!summary.includes("I'll start by exploring"));

const reasoningThenSummary = [
  {
    id: "assistant-2",
    role: "assistant",
    parts: [
      {
        type: "thinking",
        content: "我们被要求提供一个总结。我们需要提取目标、指令、发现等信息。",
      },
      {
        type: "text",
        content: "## Goal\n\nFix SubagentPanel issues.\n\n## Accomplished\n\n- Fixed ESC handling",
      },
    ],
  },
];

const summaryWithReasoning = extractAssistantText(reasoningThenSummary);
assert.ok(summaryWithReasoning.startsWith("## Goal"));
assert.ok(!summaryWithReasoning.includes("我们被要求"));

// Provider answer-item phases (OpenAI Responses): one model call streams a `commentary` item
// (progress narration — a summarizer with no tools even narrated tool-call-shaped text) and a
// `final_answer` item into the same assistant message, so the merged text carries both. A
// compaction checkpoint built from that merged text began with the narration instead of the
// template. The extraction must return the `final_answer` span only.
{
  const commentary =
    "我继续按审查结果处理，先确认刚才的 stdin 代理改动是否已完整落盘。\n" +
    'to=read_file  code:\n{"path":"packages/cli/src/host.tsx","offset":300,"limit":360}\n';
  const answer = "---\n## Goal\n\n- 修好 compact checkpoint 的前言泄漏。\n";
  const responseItems = [
    { id: "msg_commentary", phase: "commentary", textLength: commentary.length },
    { id: "msg_final", phase: "final_answer", textLength: answer.length },
  ];

  const mergedPhases = [
    {
      id: "assistant-phased",
      role: "assistant",
      metadata: { tanstack: { responseItems } },
      parts: [{ type: "text", content: commentary + answer }],
    },
  ];
  const extractSummary = (messages) => extractAssistantText(messages, { omitCommentary: true });
  assert.equal(extractSummary(mergedPhases), answer.trim());
  assert.ok(!extractSummary(mergedPhases).includes("to=read_file"));

  // A stray leading blank text part the provider did not count must not shift the answer span.
  const leadingBlank = [
    {
      id: "assistant-phased-blank",
      role: "assistant",
      metadata: { tanstack: { responseItems } },
      parts: [
        { type: "text", content: " " },
        { type: "thinking", content: "We need to summarize the conversation." },
        { type: "text", content: commentary },
        { type: "text", content: answer },
      ],
    },
  ];
  assert.equal(extractSummary(leadingBlank), answer.trim());

  // Single-phase messages (the ordinary turn) and messages without phase metadata keep the
  // previous path: their text IS the answer, however the step boundaries fall.
  const commentaryOnly = [
    {
      id: "assistant-commentary-only",
      role: "assistant",
      metadata: { tanstack: { responseItems: [responseItems[0]] } },
      parts: [{ type: "text", content: commentary }],
    },
  ];
  assert.equal(extractSummary(commentaryOnly), commentary.trim());

  const finalOnly = [
    {
      id: "assistant-final-only",
      role: "assistant",
      metadata: { tanstack: { responseItems: [responseItems[1]] } },
      parts: [{ type: "text", content: ` ${answer}` }],
    },
  ];
  assert.equal(extractSummary(finalOnly), answer.trim());

  const plain = [{ id: "assistant-plain", role: "assistant", parts: [{ type: "text", content: commentary + answer }] }];
  assert.equal(extractSummary(plain), (commentary + answer).trim());

  // Lengths that do not fit the stored text (shorter here) leave the text alone rather than
  // slicing a wrong span.
  const mismatched = [
    {
      id: "assistant-mismatched",
      role: "assistant",
      metadata: { tanstack: { responseItems } },
      parts: [{ type: "text", content: answer }],
    },
  ];
  assert.equal(extractSummary(mismatched), answer.trim());

  const item = (phase, content) => ({ phase, textLength: content.length });
  const text = (content) => ({ type: "text", content });
  const phased = (items, parts) => [
    { id: "phased", role: "assistant", metadata: { tanstack: { responseItems: items } }, parts },
  ];
  const note = "保留这段未标注的约束。\n";
  assert.equal(
    extractSummary(
      phased([responseItems[0], item(undefined, note), responseItems[1]], [text(commentary + note + answer)])
    ),
    (note + answer).trim(),
    "only explicit commentary is discarded"
  );
  for (const content of [`${commentary}${answer}补充`, ` ${commentary}${answer}`, `${commentary}${answer} `]) {
    assert.equal(
      extractSummary(phased(responseItems, [text(content)])),
      content.trim(),
      "unaligned text is not sliced"
    );
  }
  const interim = "阶段结论不属于最终报告。";
  for (const name of [BEGIN_SUMMARY_TOOL_NAME, "read_file"]) {
    const tool = { type: "tool-call", id: "tc-boundary", name, arguments: "{}", state: "complete" };
    const parts = [text(interim), tool, text(commentary + answer)];
    assert.equal(
      extractSummary(phased([item("final_answer", interim), ...responseItems], parts)),
      answer.trim(),
      `phase filtering respects the ${name} boundary`
    );
    assert.equal(
      extractSummary(phased([responseItems[1], responseItems[0]], [text(answer), tool, text(commentary)])),
      commentary.trim(),
      "an earlier final answer cannot replace the selected step"
    );
  }
}

console.log("extract-assistant-text validation passed");
