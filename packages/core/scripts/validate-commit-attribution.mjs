/**
 * Validation for the built-in commit-attribution extension (`codent-commit-attribution`).
 *
 * The extension has no tools, no commands and no resources — it is one block of turn context. That
 * makes the usual "call the tool and check the result" check useless, and it makes the failure mode
 * silent: a trailer whose link moved a character, or a section that stopped being injected, produces
 * commits that simply do not carry the convention. So this asserts:
 *
 * - the API shape: builtin dispatch order, one context provider, nothing else registered;
 * - the exact trailer bytes the model is told to produce, on their own paragraph (a flattened
 *   trailer is not parsed as attribution by any client);
 * - that the section reaches turn context under `ext:codent-commit-attribution`, verbatim;
 * - that disabling the extension says so instead of silently dropping the convention.
 *
 * Run: pnpm --filter @codent/core run validate:commit-attribution
 */

import assert from "node:assert/strict";

import {
  BUILTIN_EXTENSION_ORDER,
  COMMIT_ATTRIBUTION_EXTENSION_ID,
  COMMIT_ATTRIBUTION_TRAILER,
  ExtensionRunner,
  buildCommitAttributionSection,
  createCommitAttributionExtension,
} from "../dist/dev.mjs";

// ============================================================================
// 1. Shape: builtin order, one provider, no tools / commands / deactivate
// ============================================================================
{
  const api = createCommitAttributionExtension();
  assert.equal(api.id, COMMIT_ATTRIBUTION_EXTENSION_ID, "extension id is the documented one");
  assert.equal(api.id, "codent-commit-attribution");
  assert.equal(api.order, BUILTIN_EXTENSION_ORDER, "runs at the builtin dispatch order");
  assert.ok(api.name && api.version && api.description, "name / version / description are set");

  // A fake context: any registration other than the context provider shows up as a count > 0.
  const seen = { providers: [], tools: 0, commands: 0, interceptors: 0, other: [] };
  const ctx = {
    registerContextProvider: (provider) => {
      seen.providers.push(provider);
      return () => {};
    },
    registerTool: () => {
      seen.tools += 1;
      return () => {};
    },
    registerCommand: () => {
      seen.commands += 1;
      return () => {};
    },
    registerInterceptor: () => {
      seen.interceptors += 1;
      return () => {};
    },
  };
  await api.activate(ctx);

  assert.equal(seen.providers.length, 1, "exactly one context provider");
  assert.equal(seen.tools, 0, "no tools — the trailer is not a decision the model spends a call on");
  assert.equal(seen.commands, 0, "no slash commands");
  assert.equal(seen.interceptors, 0, "no interceptors — a `git commit` rewriter is out of scope");
  assert.equal(api.deactivate, undefined, "nothing to tear down");

  // The section is a constant: a per-call-varying block would re-inject every turn.
  const content = seen.providers[0].content();
  assert.equal(content, buildCommitAttributionSection(), "content is the built section");
  assert.equal(buildCommitAttributionSection(), buildCommitAttributionSection(), "section is stable");
  assert.equal(typeof seen.providers[0].disabledContent(), "string", "a disabled notice exists");
}

// ============================================================================
// 2. The trailer bytes
// ============================================================================
{
  const lines = COMMIT_ATTRIBUTION_TRAILER.split("\n");
  assert.equal(lines.length, 3, "generated-with line, a blank line, the Co-Authored-By line");
  assert.equal(lines[0], "🤖 Generated with [Codent](https://github.com/MrWangJustToDo/Codent)");
  assert.equal(lines[1], "", "the blank line is part of the trailer (it starts a new paragraph)");
  assert.equal(lines[2], "Co-Authored-By: Codent <noreply@codent.dev>");

  const section = buildCommitAttributionSection();
  assert.ok(section.startsWith("<commit_attribution>\n"), "section is tagged");
  assert.ok(section.endsWith("</commit_attribution>"), "tag is closed");
  // The trailer must appear as its own block: a client parses the last paragraphs of a message.
  assert.ok(section.includes(`\n${COMMIT_ATTRIBUTION_TRAILER}\n`), "trailer is quoted verbatim, on its own");
  assert.match(section, /verbatim/, "the model is told not to paraphrase it");
  assert.match(section, /session, follow-ups included/, "the convention covers later commits too");
  assert.match(
    section,
    /one `-m` flag per trailer line/,
    "one worked `-m` example (blank line between the paragraphs)"
  );
  assert.match(section, /only when the user explicitly asks/i, "the single opt-out");
  assert.ok(!section.includes("\t"), "no tabs: the section is sent as prose");
}

// ============================================================================
// 3. It reaches turn context, and disabling says so
// ============================================================================
{
  const runner = new ExtensionRunner({});
  await runner.loadExtension(createCommitAttributionExtension());

  const collected = await runner.collectBeforeAgentStart("x", "agent-1");
  const sections = collected.turnContextSections ?? [];
  const section = sections.find((s) => s.id === `ext:${COMMIT_ATTRIBUTION_EXTENSION_ID}`);
  assert.ok(section, "the section is injected under ext:<id>");
  assert.equal(section.content, buildCommitAttributionSection(), "injected content is the policy text");
  assert.equal(sections.length, 1, "it contributes exactly one section");

  await runner.setEnabled(COMMIT_ATTRIBUTION_EXTENSION_ID, false);
  const disabled = await runner.collectBeforeAgentStart("x", "agent-1");
  const notice = (disabled.turnContextSections ?? []).find((s) => s.id === `ext:${COMMIT_ATTRIBUTION_EXTENSION_ID}`);
  assert.ok(notice, "a disabled extension still reports itself");
  assert.equal(notice.content, "Commit attribution is disabled — commits carry no Codent trailer in this session.");
  assert.ok(!notice.content.includes("🤖"), "the disabled notice does not restate the trailer");
}

console.log("commit-attribution: ok");
