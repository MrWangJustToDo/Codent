# Image generation

The built-in **Image Generation** extension adds the `generate_image` tool to a local Codent terminal or local `codent acp` session with a native workspace. It is optional and does not reuse the chat model or its credentials. It is unavailable in browser, remote-environment, remote-provider, and remote-session modes.

## Configure a workspace

Add the following `imageModels` object to `global` in the workspace's `.agents/config/models.json`. Keep the existing `models` and other settings. Do not commit the API key.

```json
{
  "global": {
    "imageModels": {
      "active": "studio",
      "entries": [
        {
          "id": "studio",
          "name": "Image Studio",
          "provider": "openai",
          "model": "gpt-image-1",
          "baseURL": "https://api.openai.com/v1",
          "apiKey": "YOUR_IMAGE_API_KEY"
        }
      ]
    }
  }
}
```

Each endpoint needs a unique, case-sensitive `id` matching `[A-Za-z0-9][A-Za-z0-9_.-]*` (the reserved value `off` turns generation off), `provider: "openai"`, an image model ID, a base URL, and an explicit image API key. Use `"apiKey": ""` for a keyless gateway. Use HTTPS unless the gateway is on loopback. OpenAI Images-compatible gateways must return inline PNG data and support `/images/edits` to accept references.

In the terminal, open `/settings image-model` to choose a configured endpoint or **Off**. You can also type `/settings image-model studio` or `/settings image-model off`. The choice applies to the next request and persists per workspace. In ACP, or when editing the file manually, set `active` in the file (or `null` to turn generation off). The file is not watched: an already-active extension reads the new selection on the next request (removing the selection makes that call fail without submitting), while tool availability updates on the next session create, resume, `/new`, `/clone`, `/fork`, or chat provider-mode switch. Availability refresh is immediate for root sessions in the same runtime; other runtimes/processes notice on their next such action. Missing, invalid, or stale selections are never replaced with a fallback.

**Off** clears the selection; it does not change the extension’s manual disable preference. To keep the extension disabled even after selecting a valid endpoint, open the Extensions panel (`Ctrl+Y`), select **Image Generation**, and press `d`. Enter re-enables it without choosing an endpoint for you. Codent stores this preference separately in `.agents/config/image-generation.json`.

## Generate an image

Ask the agent to generate an image, optionally naming a workspace-relative output path such as `assets/cover.png` and listing local reference files. Approve the tool call when prompted. The tool follows the session's existing approval policy, including auto mode. Reference images are sent to the selected image endpoint. A request may be billable, and canceling it does not undo charges for work already accepted by the provider.

The local CLI/ACP host also requires the optional `sharp` image decoder; when it cannot load, the extension stays unavailable and explains why before any paid request. Codent defaults to one PNG under `assets/generated/`. A request can generate up to four images, each at most 12 MiB and 4096 pixels per side. Up to four PNG, JPEG or WebP references are allowed, totaling at most 8 MiB. Existing files are never overwritten. The transcript stores paths and dimensions, not image bytes; open a saved path in the workspace browser (`Ctrl+E`) to preview it.

## Manage endpoints in Global settings

On a supported local CLI host, open `/settings config` → **Global settings** → **Image generation**.
Add, edit, or delete endpoints, then review and confirm Save. Fields are a unique safe ID
(other than `off`), optional name, `openai` provider, model, base URL, and a masked API key.
Use HTTPS, or HTTP on localhost/127.0.0.1/::1 for a local gateway; URL credentials, queries,
and fragments are rejected. Select **Clear — explicitly keyless gateway** for an empty key.
New endpoints require an explicit key or keyless choice. No provider request is made by the editor.

Editing an endpoint does not select it. Choose **Select endpoint or Off** explicitly. Deleting or
renaming the selected endpoint requires selecting a valid replacement or Off in the same edit;
there is no automatic fallback. Unedited endpoint fields and keys, unknown settings, and chat
configuration are preserved. Cancel writes nothing.

After a successful write, the current session refreshes image availability without replacing chat.
A manually disabled extension remains disabled. If the file is saved but refresh fails, the UI
reports that distinction and retains the file: retry through `/settings image-model` or restart
the host. A write failure instead keeps the unsaved draft available to retry.

Browser, remote-session, remote-provider, and remote-workspace hosts cannot edit image credentials
through this form. Workspace-authorized raw file access is unchanged; no credential-bearing
Session status or model-catalog API is added.
