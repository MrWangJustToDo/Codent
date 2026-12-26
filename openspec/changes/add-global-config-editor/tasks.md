# Tasks

## 1. Global configuration validation and patch contracts

- [x] 1.1 Define typed global edit operations and extract/reuse domain-owned search/image validators without changing current consumer rules; verify pure tests and existing image/websearch validators, with JSDoc examples for new public helpers.
- [x] 1.2 Implement latest-raw-document touched-field merging through the owning CoreEnv and strict serialized writes; verify unknown fields, chat models/active, untouched secrets, missing blocks/files, malformed JSON/structures, and no-op saves in focused unit/filesystem tests.
- [x] 1.3 Add optimistic conflict checks for touched fields and image IDs, including legacy provider normalization; verify concurrent unrelated image/search edits survive and changed/deleted targets fail without writes. Document the in-process, not cross-process-locking, guarantee beside the helper.
- [x] 1.4 Define image endpoint add/edit/delete/rename/selection patches by stable ID; verify keyless gateways, duplicate IDs, prohibited URLs, preserved unknown endpoint fields, and explicit replacement/Off when deleting or renaming the active endpoint.

## 2. Shared editor entry and Web search form

- [x] 2.1 Add a tagged Global settings choice to the existing ConfigEditor selector and mount a separate global section form through the overlay; verify model/Append selection remains correct, active highlight is stable, Back returns to the selector, and first-run behavior is unchanged in selector tests and render-smoke.
- [x] 2.2 Retain host search override provenance separately from file-merged values and expose only presence flags to the form; verify file-only values are not misclassified and host credentials are never copied into editor drafts or output.
- [x] 2.3 Implement provider/Auto and masked Keep/Replace/Clear key steps using raw file seeds and existing input conventions; verify missing settings, legacy alias handling, untouched future provider values, cancellation with zero writes, confirmation masking, and validation errors.
- [x] 2.4 Wire global search persistence without model-catalog reload or session toolConfig mutation; keep drafts on write/conflict errors, prevent duplicate Save, and report restart-only application. Verify current session and same-process defaults remain unchanged, restart precedence remains correct, and no `/models` application hint appears.
- [x] 2.5 Update `packages/app/README.md` with the Global entry, workspace meaning of global, search override/Clear semantics, and restart requirement; verify instructions against the implemented navigation and completion text.

## 3. Image endpoint form and post-save application

- [x] 3.1 Add supported-host-gated image endpoint listing and add/edit/delete forms using shared validation, masked credentials, and explicit selection/Off; verify unsupported hosts expose no image form credentials and cancel sends no provider request or write.
- [x] 3.2 Save endpoint and selection changes in one patch transaction; reuse/factor the existing Session image refresh path without direct manager access, a second selection write, or credential-bearing status payloads. Verify selected endpoint changes refresh root availability, Off withdraws the tool, and manual disable intent remains unchanged.
- [x] 3.3 Handle post-save refresh failures as saved-with-warning rather than write failure; verify durable edits remain, chat is not recreated, availability is not falsely reported, and the next explicit refresh/restart can recover.
- [x] 3.4 Update `docs/image-generation.md` with endpoint management, selection/deletion rules, host restrictions, and refresh outcomes; verify documented fields and limits still match domain validation.

## 4. Cross-flow integration verification

- [x] 4.1 Extend the real config overlay render-smoke with Global navigation, both section confirmations, cancelled edits, write failures, secret sentinels, and returning to model/Append; verify scoped input works and existing append/metadata smoke stays green.
- [x] 4.2 Add integration coverage for remote-session/provider refusal, remote-env workspace routing for search, no image-edit bypass, no chat selection change, and concurrent image selection/search saves; verify no secrets appear in status, logs, command output, or errors.
- [x] 4.3 Build affected packages in dependency order; run changed-file ESLint/Prettier, affected package typechecks, app tests, app render-smoke, and focused core image-config/websearch/serialization and app import-boundary validators. Call LSP diagnostics on changed source and record any unrelated failures separately.
- [x] 4.4 Run `openspec validate add-global-config-editor --strict` and `git diff --check`; verify task completion against the three delta specs without modifying unrelated changes or untracked images.

## Workflow follow-up

- Obtain approval of the proposal/design/specs before applying implementation.
- Archive only after implementation and review, synchronizing these deltas into the existing capabilities without replacing unrelated requirements.
