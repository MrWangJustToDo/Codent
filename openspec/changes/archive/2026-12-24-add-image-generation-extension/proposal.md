# Proposal

## Why

Codent can preview workspace images but cannot generate them as an agent tool. Use TanStack AI's existing image activity and provider adapters so image generation stays independent of the active chat model.

## What Changes

- Add a built-in Image Generation extension and an approval-gated `generate_image` tool for local workspaces. Keep the extension visible with an explanation when unavailable.
- Add an independent workspace image endpoint catalog and persistent selection under `global.imageModels` in `.agents/config/models.json`. Add `/settings image-model` to select a configured endpoint or disable generation without changing the chat model.
- Generate images from text or bounded workspace reference images. Save reusable image files and return paths and metadata; reuse existing workspace preview.
- First release: OpenAI Images-compatible endpoints via TanStack's official adapter. No video, endpoint CRUD in settings, remote generation, or transcript player/gallery.

## Capabilities

### New Capabilities

- `image-generation`: Workspace image endpoint selection, extension availability, approved image generation and file output.

### Modified Capabilities

None.

## Impact

Core builtin registration, extension lifecycle, workspace configuration and bounded file output; local `/settings` and extension status presentation; TanStack OpenAI image adapter dependency; release and browser builds; usage documentation and offline regression checks.
