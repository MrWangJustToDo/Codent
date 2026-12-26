# Proposal

## Why

`/settings config` can edit model connections but cannot edit the workspace document's `global` settings. Web-search credentials and image endpoints therefore require hand-editing JSON despite already having runtime consumers.

## What Changes

- Add **Global settings** beside model entries and Append in the existing configuration selector. Reuse the full-screen edit, back, confirm, cancel, and save flow without inventing a model entry index for global.
- Offer separate Web search and Image generation forms. Edit search provider/keys and manage image endpoints plus explicit selection/Off; do not expose obsolete runtime settings or arbitrary JSON.
- Save touched fields against the latest raw document through the owning CoreEnv. Preserve models, active chat selection, unrelated global fields, unknown fields, and untouched secrets.
- Mask credentials in inputs and confirmations. Distinguish keeping, replacing, and clearing values; explain host/environment overrides without displaying their secret values.
- Keep web-search changes restart/re-bootstrap-only. Apply image endpoint changes through the existing image selection/availability mechanisms, preserving manual disable intent and never selecting a fallback endpoint.
- Preserve current remote-session/provider restrictions; use the remote workspace env when only remote-env is active. Gate image editing by existing image-host restrictions.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `app-session-only`: add global configuration editing in the existing selector, safe document patches, secret handling, and host boundaries.
- `websearch-providers`: specify file-value editing, override visibility, clear semantics, and restart-only application of saved search settings.
- `image-generation`: add endpoint management through Global settings while preserving selection, validation, and extension availability contracts.

## Impact

Affected areas are the app's ConfigEditor/overlay and save helpers, core configuration validation and image-settings helpers, focused tests/render-smoke, and user documentation. No new dependencies, chat wire changes, Session command for hot-applying search settings, provider secret-discovery endpoint, or changes to the first-run model wizard are planned. Image edits only request the existing runtime to refresh availability after the file is saved. Existing model edit/append behavior stays intact. Implementation waits for approval of this change.
