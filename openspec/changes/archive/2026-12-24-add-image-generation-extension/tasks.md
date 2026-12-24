## 1. Configuration and lifecycle

- [x] 1.1 Add isolated image catalog parsing, status diagnostics, independent raw selection and manual-disable persistence, and local host eligibility. Test missing, malformed, duplicate, disabled, stale, and reordered configurations; protect credentials and existing settings.
- [x] 1.2 Register the built-in extension centrally and reconcile unavailable, enabled, and manually disabled states without rebuilding sessions. Cover enable/re-enable, working endpoint switches, remote gating, and persistent manual disable (including disabling while inactive and then repairing configuration). Verify no tool registration when inactive.

## 2. Generation and artifacts

- [x] 2.1 Pin the compatible TanStack OpenAI adapter and implement the image-only wrapper, explicit transport, approval, timeout and cancellation. Use fake transport to exercise generation, reference-image upload, custom model IDs, error redaction and no automatic paid retry.
- [x] 2.2 Validate workspace references and response payloads. Add exclusive workspace file creation and file-reference output. Test invalid results, path escape, collisions and partial writes; verify workspace preview with a saved fixture.

## 3. Settings and verification

- [x] 3.1 Add `/settings image-model` selection, current endpoint, off, and unavailable reasons, preserving existing model and unrelated fields. Cover keyboard selection, persist/reopen, failed write, live tool switch and disabled extension behavior.
- [x] 3.2 Document configuration and supported hosts; run focused offline regressions, App tests and render smoke, build/lint/typecheck, applicable full validators, and release bundle checks. Do not require a paid API call for CI.
