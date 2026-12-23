# Image generation

The built-in **Image Generation** extension adds the `generate_image` tool to a local Codent terminal or local `codent acp` session with a native workspace. It is optional and does not reuse the chat model or its credentials. It is unavailable in browser, remote-environment, remote-provider, and remote-session modes.

## Configure a workspace

Add the following `imageModels` object to `global` in the workspace's `.agents/config/models.json`. Keep the existing `models` and other settings. Do not commit the API key.

```json
{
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
```

Each endpoint needs a unique, case-sensitive `id`, an image model ID, a base URL, and an explicit image API key. Use `"apiKey": ""` for a keyless gateway. Use HTTPS unless the gateway is on loopback. OpenAI Images-compatible gateways must return inline PNG data and support `/images/edits` to accept references.

In the terminal, open `/settings image-model` to choose a configured endpoint or **Off**. You can also type `/settings image-model studio` or `/settings image-model off`. The choice applies to the next request and persists per workspace. In ACP, set `active` in the file. Set it to `null` to turn generation off. Missing, invalid, or stale selections are never replaced with a fallback.

**Off** clears the selection; it does not change the extension’s manual disable preference. To keep the extension disabled even after selecting a valid endpoint, open the Extensions panel (`Ctrl+Y`), select **Image Generation**, and press `d`. Enter re-enables it without choosing an endpoint for you. Codent stores this preference separately in `.agents/config/image-generation.json`.

## Generate an image

Ask the agent to generate an image, optionally naming a workspace-relative output path such as `assets/cover.png` and listing local reference files. Approve the tool call when prompted. The tool follows the session's existing approval policy, including auto mode. Reference images are sent to the selected image endpoint. A request may be billable, and canceling it does not undo charges for work already accepted by the provider.

Codent defaults to one PNG under `assets/generated/`. A request can generate up to four images, each at most 12 MiB and 4096 pixels per side. Up to four PNG, JPEG or WebP references are allowed, totaling at most 8 MiB. Existing files are never overwritten. The transcript stores paths and dimensions, not image bytes; open a saved path in the workspace browser (`Ctrl+E`) to preview it.
