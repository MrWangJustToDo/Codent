# Spec Delta

## ADDED Requirements

### Requirement: Global settings manage image endpoint configuration

On supported image-generation hosts, Global settings SHALL allow adding, editing, and deleting workspace image endpoints and explicitly selecting an endpoint or Off. The form SHALL use existing endpoint validation, keep credentials masked, and preserve unknown fields on retained entries. Editing an endpoint SHALL NOT select it implicitly.

#### Scenario: Add a keyless gateway
- **WHEN** the user adds an endpoint with a unique safe ID, supported provider, model, allowed URL, and an explicitly empty API key
- **THEN** the saved endpoint remains keyless and other entries and active selection remain unchanged unless explicitly edited
- **AND** no request is made to the image provider during editing or saving

#### Scenario: Invalid endpoint
- **WHEN** an edited endpoint has a duplicate ID, invalid model or key, or a URL forbidden by the image endpoint rules
- **THEN** confirmation is blocked with a field-specific error that does not echo credentials
- **AND** no configuration is written

#### Scenario: Delete or rename the active endpoint
- **WHEN** the user deletes or renames the selected endpoint
- **THEN** Save requires an explicit valid replacement selection or Off in the same edit
- **AND** the editor never selects another endpoint automatically

### Requirement: Image configuration saves preserve availability and isolation semantics

A confirmed image edit SHALL preserve manual disable intent and refresh availability through the existing supported-host mechanism after saving. A valid selected endpoint SHALL be used by the next image call, without replacing chat. Unsupported hosts SHALL NOT load or display image credentials through this editor.

#### Scenario: Repair configuration without restarting chat
- **WHEN** the user saves a valid selected endpoint on a supported host
- **THEN** the existing root runtime refreshes image availability without recreating chat
- **AND** a manually disabled extension remains disabled until explicitly enabled

#### Scenario: Refresh fails after persistence
- **WHEN** image settings are written but availability refresh fails
- **THEN** the edit remains saved and the UI reports saved-but-refresh-failed with a retry or restart instruction
- **AND** the UI does not claim the tool is available or roll back the saved document

#### Scenario: Image editing is unavailable on this host
- **WHEN** a browser, remote workspace, remote provider, or remote session cannot use image generation
- **THEN** the image section reports its unavailability without exposing image endpoint credentials or offering a bypass
