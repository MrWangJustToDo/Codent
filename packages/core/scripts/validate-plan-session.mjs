/**
 * Validation for plan-mode session restore + approval auto-approve gating.
 *
 * Run: pnpm --filter @codent/core run validate:plan-session
 */

import assert from "node:assert/strict";

import { PLAN_TODO_TITLE, PlanModeController, TodoManager, createAgentEventBus, createTodoTool } from "../dist/dev.mjs";

const todoManager = new TodoManager();
const controller = new PlanModeController({
  getTodoManager: () => todoManager,
});
const bus = createAgentEventBus();
todoManager.setEventBus(bus);
controller.setEventBus(bus);

assert.equal(controller.shouldAutoApproveTools(), false);

controller.enable();
assert.equal(controller.shouldAutoApproveTools(), true);

await controller.applyStructuredPlan({
  goal: "Session restore demo",
  steps: ["Explore", "Implement", "Verify"],
  keyFiles: ["src/index.ts"],
});
assert.equal(controller.getPhase(), "ready");
assert.equal(controller.shouldAutoApproveTools(), true);

const began = controller.beginExecution();
assert.equal(began.ok, true);
assert.equal(controller.getPhase(), "executing");
assert.equal(controller.shouldAutoApproveTools(), true);
assert.equal(todoManager.isPlanBound(), true);
assert.equal(todoManager.isAutoClearEnabled(), false);

// Simulate persist → restore on a fresh controller (todos restored separately).
const snapshot = controller.getState();
const todos = todoManager.getItems();
const title = todoManager.getTitle();
const planBound = todoManager.isPlanBound();

const restoredTodos = new TodoManager();
restoredTodos.restoreTodos(todos, { title, planBound });
restoredTodos.setAutoClearEnabled(true); // would be dangerous without plan restore

const restored = new PlanModeController({
  getTodoManager: () => restoredTodos,
});
const restoredBus = createAgentEventBus();
restoredTodos.setEventBus(restoredBus);
restored.setEventBus(restoredBus);
assert.equal(restored.shouldAutoApproveTools(), false);

restored.restoreState(snapshot);
assert.equal(restored.getPhase(), "executing");
assert.equal(restored.shouldAutoApproveTools(), true);
assert.equal(restoredTodos.isPlanBound(), true);
assert.equal(restoredTodos.isAutoClearEnabled(), false);
assert.equal(restoredTodos.getTitle(), PLAN_TODO_TITLE);

// Completing all todos after restore should still enter retro.
restoredTodos.update(
  restoredTodos.getItems().map((item) => ({
    content: item.content,
    status: "completed",
    priority: item.priority,
  })),
  PLAN_TODO_TITLE
);
assert.equal(restored.getPhase(), "retro");
// Retro auto-approves too: it is the same run of the same approved plan, and it is where the
// plan's Verification checklist is executed. This expectation used to be `false`, which meant
// the identical commands ran unprompted in `executing` and then prompted again in `retro`.
assert.equal(restored.shouldAutoApproveTools(), true);

// Retro WITHOUT seeded todos still bypasses approval prompts; tool availability remains phase-scoped.
const retroUnseeded = new PlanModeController({ getTodoManager: () => new TodoManager() });
retroUnseeded.restoreState({
  phase: "retro",
  planMarkdown: "## Plan\n1. x",
  steps: [{ step: 1, text: "x" }],
  enabledAt: Date.now(),
  todosSeeded: false,
  preservedExistingTodos: false,
  planFilePath: null,
});
assert.equal(retroUnseeded.getPhase(), "retro");
assert.equal(retroUnseeded.shouldAutoApproveTools(), true);

// Off snapshot clears phase without wiping unrelated todos.
const otherTodos = new TodoManager();
otherTodos.update([{ content: "Keep me", status: "pending", priority: "medium" }], "Other");
const clearCtrl = new PlanModeController({
  getTodoManager: () => otherTodos,
});
clearCtrl.restoreState(null);
assert.equal(clearCtrl.getPhase(), "off");
assert.equal(otherTodos.getItems().length, 1);

// ---------------------------------------------------------------------------
// Todo ownership is planBound alone — the title never confers plan ownership, and the binding
// does not outlive the plan phase it was minted in.
// ---------------------------------------------------------------------------

// An agent list merely *named* "Plan" is agent-owned.
const titledTodos = new TodoManager();
titledTodos.update([{ content: "step", status: "pending", priority: "medium" }], PLAN_TODO_TITLE);
assert.equal(titledTodos.isPlanBound(), false);
assert.equal(
  titledTodos.getSource(),
  "agent",
  'a title of "Plan" must not make an agent list plan-owned — the title is authorable, so '
);

// A stale persisted binding is released once no plan phase is live. This is the latch that used
// to keep EVERY later agent list rendering as plan steps until /new.
const staleTodos = new TodoManager();
staleTodos.restoreTodos(
  [
    {
      id: "a",
      content: "Compaction timing + abort",
      status: "pending",
      priority: "medium",
      createdAt: 1,
      updatedAt: 1,
    },
  ],
  { title: "Compaction timing + abort", planBound: true }
);
assert.equal(staleTodos.getSource(), "plan", "restoring a plan-bound list is plan-owned on its face");
const staleCtrl = new PlanModeController({ getTodoManager: () => staleTodos });
staleCtrl.enable();
staleCtrl.disable();
assert.equal(staleTodos.isPlanBound(), false, "leaving plan mode must release the binding");
staleTodos.update(
  [{ content: "propose fix-workspace-diff-untracked-dir", status: "pending", priority: "medium" }],
  "propose fix-workspace-diff-untracked-dir"
);
assert.equal(
  staleTodos.getSource(),
  "agent",
  "an agent list written after plan mode ended must not inherit plan ownership"
);

// The `todo` tool must not be able to MINT a plan binding at all. The model authorises every
// title it sends, so a title check here was a second, weaker authority for a decision the plan
// seed path already owns (and the weaker one is what made an agent list named "Plan" render as
// plan steps for the rest of the session). No `getPlanMode` is passed — the tool has no phase
// input, and both halves of the invariant are asserted: a plan title cannot bind, and the tool
// cannot RELEASE a binding the seed path minted either.
const toolTodos = new TodoManager();
const tool = createTodoTool({ todoManager: toolTodos });
await tool.execute({ todos: [{ content: "s", status: "pending", priority: "medium" }], title: PLAN_TODO_TITLE });
assert.equal(toolTodos.isPlanBound(), false, "no phase input → the tool never binds");
assert.equal(toolTodos.getSource(), "agent", 'a todo tool call titled "Plan" is agent-owned');

toolTodos.setPlanBound(true);
await tool.execute({ todos: [{ content: "s", status: "pending", priority: "medium" }], title: "My own list" });
assert.equal(toolTodos.isPlanBound(), true, "the tool must not release a seed-path binding either");
assert.equal(toolTodos.getSource(), "plan", "ownership survives an ordinary tool update");

// Stuck executing without seeded todos still bypasses approval prompts; the phase's tool filter
// independently determines which tools are available.
const stuck = new PlanModeController({
  getTodoManager: () => new TodoManager(),
});
stuck.restoreState({
  phase: "executing",
  planMarkdown: "## Plan\n1. x",
  steps: [{ step: 1, text: "x" }],
  enabledAt: Date.now(),
  todosSeeded: false,
  preservedExistingTodos: false,
  planFilePath: null,
});
assert.equal(stuck.getPhase(), "executing");
assert.equal(stuck.shouldAutoApproveTools(), true);

// Every phase transition is session state: quitting right after `/mode done` used to restore
// `retro` + `todosSeeded` (auto-approving tools the user had left). A restore must NOT write.
{
  let persists = 0;
  const transitional = new PlanModeController({
    getTodoManager: () => new TodoManager(),
    persist: () => {
      persists += 1;
    },
  });

  transitional.enable();
  const afterEnable = persists;
  assert.ok(afterEnable > 0, "entering planning persists");

  await transitional.applyStructuredPlan({
    goal: "persist phases",
    steps: ["one", "two"],
    keyFiles: ["src/index.ts"],
  });
  const afterReady = persists;
  assert.ok(afterReady > afterEnable, "planning → ready persists");

  transitional.beginExecution();
  const afterExecuting = persists;
  assert.ok(afterExecuting > afterReady, "review → building persists");

  transitional.cancelExecution();
  assert.ok(persists > afterExecuting, "building → review persists");

  const beforeRestore = persists;
  transitional.restoreState(transitional.getState());
  assert.equal(persists, beforeRestore, "hydrating from disk must not write its own partial state");
}

// A persisted `todosSeeded:true` is a CLAIM; the live list is the evidence. The derived state
// controls plan-owned todo lifecycle and must not outlive the list it was granted for.
{
  const planState = (todosSeeded) => ({
    phase: "executing",
    planMarkdown: "## Plan",
    steps: [{ step: 1, text: "One" }],
    enabledAt: 1,
    todosSeeded,
    preservedExistingTodos: false,
    planFilePath: null,
  });

  const empty = new TodoManager();
  const emptyController = new PlanModeController({ getTodoManager: () => empty });
  emptyController.restoreState(planState(true));
  assert.equal(emptyController.getState().todosSeeded, false, "a claim with no live list is not seeded");
  assert.equal(emptyController.shouldAutoApproveTools(), true, "an active plan phase bypasses approval prompts");

  const unrelated = new TodoManager();
  unrelated.update([{ content: "Something else", status: "pending", priority: "medium" }], "My list");
  const unrelatedController = new PlanModeController({ getTodoManager: () => unrelated });
  unrelatedController.restoreState(planState(true));
  // Simulate adoption overwriting the binding with the persisted `todoPlanBound:false`.
  unrelated.restoreTodos(unrelated.getItems(), { planBound: false });
  unrelatedController.reapplyTodoBinding();
  assert.equal(unrelated.getSource(), "agent", "an unrelated list is not bound by the claim");
  assert.equal(unrelatedController.shouldAutoApproveTools(), true);
  assert.equal(unrelated.isAutoClearEnabled(), true, "no evidence re-opens auto-clear");

  const legacy = new TodoManager();
  legacy.update([{ content: "One", status: "completed", priority: "medium" }], "Plan");
  legacy.restoreTodos(legacy.getItems(), { planBound: false });
  const legacyController = new PlanModeController({ getTodoManager: () => legacy });
  legacyController.restoreState(planState(true));
  legacyController.reapplyTodoBinding();
  assert.equal(legacy.getSource(), "plan", "step-content match repairs the lost legacy binding");
  assert.equal(legacyController.shouldAutoApproveTools(), true);
  assert.equal(legacy.isAutoClearEnabled(), false, "a seeded plan keeps auto-clear off");
}

// A restored OFF session whose persisted todo list says `planBound: true`: restoreState clears the
// stale binding, then adoption's restoreTodos writes it back from disk. Post-commit
// reapplyTodoBinding must release it again and publish the corrected `session:plan`.
{
  const offTodos = new TodoManager();
  offTodos.update([{ content: "Unrelated task", status: "pending", priority: "medium" }], "My list");
  const offController = new PlanModeController({ getTodoManager: () => offTodos });
  const offBus = createAgentEventBus();
  offTodos.setEventBus(offBus);
  offController.setEventBus(offBus);

  const published = [];
  offBus.on("session:plan", (event) => published.push(event.payload));

  offController.restoreState(null);
  assert.equal(offController.getPhase(), "off");
  // Adoption restores the target list and its independently persisted stale binding.
  offTodos.restoreTodos(offTodos.getItems(), { planBound: true });
  assert.equal(offTodos.isPlanBound(), true, "adoption reintroduced the persisted stale binding");

  published.length = 0; // drop the listener's initial retained replay
  offController.reapplyTodoBinding();
  assert.equal(offController.getPhase(), "off");
  assert.equal(offTodos.isPlanBound(), false, "off phase releases the stale plan binding after adoption");
  assert.equal(offTodos.isAutoClearEnabled(), true, "off phase restores normal todo auto-clear");
  assert.equal(offTodos.getSource(), "agent", "an off session's list is never plan-owned");
  assert.equal(offController.getState().todosSeeded, false, "published state reports todosSeeded:false for off");
  assert.equal(published.length, 1, "reapplyTodoBinding publishes one post-adoption session:plan projection");
  assert.ok(
    published[0].phase === "off" && published[0].todosSeeded === false && published[0].planMarkdown === null,
    "the published projection reflects the adopted off phase"
  );

  // Clearing again on a second adoption stays idempotent (no re-binding from an earlier phase).
  offTodos.restoreTodos(offTodos.getItems(), { planBound: true });
  offController.reapplyTodoBinding();
  assert.equal(offTodos.isPlanBound(), false, "a second post-adoption repair still releases the binding");
}

// reapplyTodoBinding must publish exactly ONE final session:plan projection per call:
// - executing → retro (maybeEnterRetro already publishes its own notifyChange)
// - active unseeded (no transition)
{
  const planState = (todosSeeded) => ({
    phase: "executing",
    planMarkdown: "## Plan\n1. Step",
    steps: [{ step: 1, text: "Step" }],
    enabledAt: 1,
    todosSeeded,
    preservedExistingTodos: false,
    planFilePath: null,
  });

  const retroTodos = new TodoManager();
  retroTodos.update([{ content: "Step", status: "completed", priority: "medium" }], PLAN_TODO_TITLE);
  const retroController = new PlanModeController({ getTodoManager: () => retroTodos });
  const retroBus = createAgentEventBus();
  retroTodos.setEventBus(retroBus);
  retroController.setEventBus(retroBus);
  retroController.restoreState(planState(true));
  assert.equal(retroController.getPhase(), "executing", "restore leaves the completion transition to post-adoption");
  const retroPublished = [];
  retroBus.on("session:plan", (event) => retroPublished.push(event.payload));
  retroPublished.length = 0;
  retroController.reapplyTodoBinding();
  assert.equal(retroController.getPhase(), "retro");
  assert.equal(retroPublished.length, 1, "executing → retro publishes one session:plan (not two)");
  assert.equal(retroPublished[0].phase, "retro");
  assert.equal(retroPublished[0].todosSeeded, true);

  const emptyTodos = new TodoManager();
  const emptyController = new PlanModeController({ getTodoManager: () => emptyTodos });
  const emptyBus = createAgentEventBus();
  emptyTodos.setEventBus(emptyBus);
  emptyController.setEventBus(emptyBus);
  emptyController.restoreState(planState(true));
  const emptyPublished = [];
  emptyBus.on("session:plan", (event) => emptyPublished.push(event.payload));
  emptyPublished.length = 0;
  emptyController.reapplyTodoBinding();
  assert.equal(emptyController.getPhase(), "executing");
  assert.equal(emptyPublished.length, 1, "active unseeded reapply publishes one session:plan");
  assert.equal(emptyPublished[0].phase, "executing");
  assert.equal(emptyPublished[0].todosSeeded, false);

  const activeTodos = new TodoManager();
  activeTodos.update([{ content: "Step", status: "pending", priority: "medium" }], PLAN_TODO_TITLE);
  const activeController = new PlanModeController({ getTodoManager: () => activeTodos });
  const activeBus = createAgentEventBus();
  activeTodos.setEventBus(activeBus);
  activeController.setEventBus(activeBus);
  activeController.restoreState(planState(true));
  const activePublished = [];
  activeBus.on("session:plan", (event) => activePublished.push(event.payload));
  activePublished.length = 0;
  activeController.reapplyTodoBinding();
  assert.equal(activeController.getPhase(), "executing");
  assert.equal(activePublished.length, 1, "active seeded reapply publishes one session:plan");
  assert.equal(activePublished[0].todosSeeded, true);
}

console.log("validate:plan-session OK");
