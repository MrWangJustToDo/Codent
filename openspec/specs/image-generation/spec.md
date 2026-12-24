# image-generation Specification

## Purpose

Enable agents to generate reusable workspace images through an independently configured image endpoint.

## Requirements

### Requirement: Workspace image endpoint selection

Codent SHALL maintain an optional image-only endpoint catalog under `global.imageModels` in the workspace model configuration. `/settings image-model` SHALL select one configured endpoint by stable ID or turn image generation off without changing the chat model. An omitted, disabled, or invalid selection SHALL NOT silently fall back to another endpoint or the chat model.

#### Scenario: Switch persists and takes effect live
- **WHEN** a user selects a valid image endpoint
- **THEN** Codent persists only the image selection and preserves other configuration, including unknown fields
- **AND** the next image call uses that endpoint without recreating the chat session
- **AND** a subsequent session in the same workspace uses that selection even if entries are reordered

#### Scenario: The catalog is missing, invalid, or cannot be saved
- **WHEN** the catalog is missing, its selected entry is invalid, or a settings write fails
- **THEN** Codent reports the relevant condition, does not start a paid request through a fallback endpoint, and leaves the chat model usable
- **AND** a failed write does not apply or display the requested new selection as effective

### Requirement: Built-in extension availability

Codent SHALL list a built-in Image Generation extension. It SHALL expose `generate_image` only while enabled, configured with a valid selection, and running on a supported local host. An unavailable extension SHALL explain why, and deliberately disabling it SHALL NOT erase the configuration.

#### Scenario: Configure or disable after startup
- **WHEN** an unavailable local extension receives a valid selection, or the user enables it after correcting configuration
- **THEN** the tool becomes available without restarting chat, provided the user did not explicitly leave the extension disabled
- **AND** explicitly turning image generation off withdraws it from future calls

#### Scenario: Manual disable survives configuration recovery
- **WHEN** the user disables the extension in the extension panel, even while no image endpoint is selected
- **THEN** Codent persists the disable intent separately from the endpoint selection
- **AND** selecting a valid endpoint or reopening the workspace does not enable the tool until the user explicitly enables the extension
- **AND** enabling in the panel does not choose an endpoint if none is selected

#### Scenario: Remote isolation and provider failures
- **WHEN** the host is unsupported or a generation request fails
- **THEN** unsupported hosts cannot run generation or disclose image endpoint credentials
- **AND** a request failure is reported as a tool failure without marking a valid configuration unavailable

### Requirement: Approved image generation and workspace output

The image tool SHALL use the selected TanStack image adapter, honor the existing approval and cancellation policy, and enforce bounded inputs, outputs, and execution time. Reference images SHALL come from the current workspace. On success, Codent SHALL save validated image files inside the workspace without overwriting existing files and return file references and useful metadata rather than binary payloads in the transcript.

#### Scenario: Generate and preview a file
- **WHEN** an authorized image request succeeds
- **THEN** the user can locate and preview the saved image in the workspace and continue to reference it after reopening the session

#### Scenario: Refused or unsafe requests
- **WHEN** approval is denied, inputs escape the workspace, output exceeds limits, or the output path is already occupied
- **THEN** Codent does not overwrite files or save unsafe output
- **AND** denied or locally invalid requests are rejected without a provider call whenever detected before submission
