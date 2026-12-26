# Design

## Context

See [proposal.md](./proposal.md) for motivation and the three delta specs for acceptance behavior.

Observed constraints:

- `ConfigEditor.tsx:283` builds the model/Append picker and treats an unmatched entry index as Append. Its draft and `parseDraft` represent a direct model connection, not global settings.
- `ConfigEditorOverlay.tsx:65` closes before asynchronous persistence. `apply-models-config-edit.ts:88` merges a model entry, reloads the model catalog, and does not update session tool configuration. Global saves need a separate result contract and retryable error state.
- `models-config.ts:63` validates only global search fields. `image-models-config.ts:79` parses image settings independently. Rewriting either validated projection would discard unknown raw fields.
- `update-models-config.ts:28` serializes read/modify/write per workspace in this process and accepts a strict write policy. It is not a cross-process filesystem lock.
- `use-config.ts:111` merges host search settings over file values during bootstrap. The resulting merged toolConfig no longer identifies which values originated at the host.
- `/settings image-model` already uses Session commands for status/selection. These return sanitized status; they must not be expanded to return image credentials.

## Goals / Non-Goals

**Goals:** keep editor targets typed; share interaction primitives rather than couple global to a connection draft; save only owned fields; preserve host/env provenance and secret boundaries; distinguish persistence from post-save availability.

**Non-Goals:** no arbitrary JSON editor, legacy runtime knobs, new slash-command grammar, live search hot-update, ACP form, remote administrative API, schema-wide rewrite, or cross-process locking guarantee. No first-run global wizard is added. Existing model editing behavior is not redesigned.

## Decisions

### 1. Typed targets and a separate global form

Add a tagged selection target (`entry`, `append`, `global`) to the existing picker and dispatch by option value, not positional fall-through. Keep the current initial active-entry highlight. Global opens a section selector with Web search and Image generation, then uses the existing input/picker and confirmation conventions. Back from the section selector returns to configuration selection; cancel exits without writes.

Implement global sections in cohesive components/helpers outside the already 672-line model form. Reuse field input, masking, and layout behavior where practical, not one giant union of unrelated form steps. Preserve drafts until save succeeds; disable duplicate submission while saving. Rejected alternative: fake model indices and a synthetic `ModelsConfig` draft, which could alter models or active selection.

### 2. Explicit patch semantics and raw-file authority

Load the editor seed from the owning `useCoreEnv()` with raw config I/O. Never seed file fields from the effective session configuration. Missing global/section objects are empty, but a present non-object block or malformed JSON produces a non-destructive error. A missing file may be created with only the edited global fields; do not invent chat models or active selection.

Use typed per-field operations: untouched, set(value), and delete. Secrets have explicit Keep/Replace/Clear; an empty replacement is only valid for an image endpoint's explicitly keyless gateway. Search Clear deletes the file key. Provider Auto writes `auto`. Normalize the legacy search provider alias to `provider` on Web search save, retaining unrelated fields; include both alias fields in conflict checks when normalization owns them.

At Save, call `updateModelsConfigFile(env, transform, true)` and merge into the latest raw document. Keep unknown fields at every untouched nesting level, including retained image endpoint fields. Address image endpoints by original stable ID, not array index; additions append, removals target a specific ID, renames reject collisions. Compare touched paths with their opening values inside the transform and reject a conflict without writing. A user can explicitly reload to discard the stale draft and retry. Preserve unrelated concurrent changes. If a target entry/block was removed or structurally replaced, reject rather than resurrect it implicitly.

A no-change confirmation performs no write. Save errors remain in the form, retain the draft, and use safe fixed error categories rather than interpolating raw configuration or credential-bearing exceptions. Rejected alternative: replacing `global` or the image entries array from a stale form snapshot.

### 3. One validation owner per domain

Reuse/extract the existing core search-field and image-endpoint validation/normalization into narrow domain helpers for both the editor and current consumers; do not make app duplicate URL/key/ID rules. Chat parsing still does not become the serializer for image config. Any public helper additions are limited to configuration I/O, pure validation, and serializable types; app must not import managers or internal runners.

The search provider chooser uses established provider choices and preserves an untouched future provider value rather than erasing it. Image fields are ID, optional name, supported provider, model, URL, and key. Image selection has Keep/current, an explicit endpoint, and Off. Deleting/renaming the active endpoint requires explicit replacement/Off; selection is committed with endpoint changes in one write. Invalid untouched siblings remain raw and are not silently dropped; edited endpoints and explicitly selected endpoints must pass domain validation.

### 4. Preserve provenance without changing runtime behavior

Retain the original host-supplied search configuration separately from the file-merged effective toolConfig during app initialization. Derive only override-presence flags for presentation; never expose host credential values to the form. This avoids misidentifying an old file-derived value as a host override. No additional environment reads through CoreEnv are introduced for credentials.

Search Save neither updates effective session/default toolConfig nor triggers chat-catalog reload. Its completion text says restart/re-bootstrap is required; `/models` and same-process new conversations are not an application mechanism. Restart uses the existing merge precedence. Rejected alternative: adding a Session command that hot-applies search settings for a form-only feature. The image refresh command only reconciles extension availability from the already-saved file.

### 5. Image application through the existing Session boundary

Before loading image fields, enforce the current image-host support policy, separate from the overall model editor's remote-session/provider gate. Remote-env alone can edit search settings in its workspace, but cannot access image editing. Browser and other unsupported image hosts see a reason, not image credentials.

Read image secrets only from workspace-authorized raw config I/O in the local form; do not add credentials to Session status, model catalog, transcript, or provider info. Commit endpoint edits and selection once, then reuse the existing Session image selection/availability refresh path. If needed, factor that path so a committed catalog can trigger refresh without a second selection write; never access a manager directly from app. Preserve `.agents/config/image-generation.json` disable intent.

If post-save refresh fails, return a saved-with-warning result, close with an honest retry/restart instruction, and never roll back disk or claim availability. Other runtimes retain their established next-refresh behavior. Search-only saves do not depend on an image runtime or network/provider availability.

### 6. Extension boundary for future LLM capabilities

The Global editor owns workspace-wide configuration domains, not every feature related to an LLM. Model-specific capabilities and reasoning settings stay in the model metadata/capability pipeline (`ModelCapability`, `modelInfoOverrides`, provider metadata and their consumers); they do not become global sections unless the setting is truly shared by the workspace. Workspace-wide credentials, service endpoints, and tool preferences may become new sections when a concrete consumer exists.

Each section keeps its own schema, typed patch, secret/host policy, and application timing. A small typed section registry owns only stable routing metadata (section ID, raw `global` key, and host availability gate). It is not a dynamic plugin or arbitrary JSON form. Adding a section must add its domain adapter and UI form, then be checked exhaustively at patch and post-save application boundaries. Complex nested values use a domain patch executor; the generic field operation remains for shallow owned fields. Image catalog shape and endpoint field ownership stay with the image domain, outside the chat `ModelsConfig` projection so unknown raw fields remain preservable.

## Risks / Trade-offs

- [Search changes are not immediate] → show restart-only messaging before confirmation and after saving; test current-session stability.
- [Read/modify/write cannot prevent all external-process races] → use in-process serialization and touched-field conflicts; document that independent processes racing after the read are outside this change's locking guarantee.
- [Raw reads can contain secrets for multiple sections] → never log whole documents; pass only the relevant section to each form; do not deserialize image fields on unsupported hosts; test outputs with sentinel secrets.
- [Extraction accidentally changes image validation or availability] → keep existing validators and add editor-specific regression cases for keyless gateways, HTTP restrictions, explicit selection, and manual disable.
- [Existing app spec mentions provider reload after model editing] → this change adds global-specific behavior; model save/reload remains unchanged. A global-only save must not reload unrelated chat providers.
- [Picker changes break positional smoke tests] → test option identities and update real-render navigation assertions rather than rely on old offsets.

## Migration Plan

No on-disk migration or default global block is required. Implement validation/patch primitives first, then UI wiring and post-save refresh, then tests/docs. Existing files remain usable. Rollback removes the UI/helper additions; saved settings remain in the existing supported format and require no rollback conversion.
