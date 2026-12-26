# Spec Delta

## ADDED Requirements

### Requirement: Global settings share the configuration editor flow

The running app SHALL offer Global settings beside model entries and Append in `/settings config`. Global editing SHALL use the same full-screen form, back, confirmation, cancel, and save conventions as model editing, without changing model edit, append, or first-run behavior.

#### Scenario: Open global without a saved block
- **WHEN** the user selects Global settings and the workspace document has no global block
- **THEN** the editor offers Web search and Image generation sections with unset values
- **AND** opening or navigating the editor does not write configuration or select a chat model

#### Scenario: Cancel before saving
- **WHEN** the user changes a global field and cancels before confirming Save
- **THEN** no file is written and no running session or image availability is changed

#### Scenario: Return to configuration selection
- **WHEN** the user navigates back from the global section selection
- **THEN** the existing configuration selector is shown without treating Global settings as a model entry or Append

### Requirement: Global edits preserve unrelated configuration

Global saves SHALL patch only explicitly edited fields in the latest workspace document. They SHALL preserve chat models, chat active selection, unrelated global fields, unknown fields, and untouched credentials. Invalid JSON or incompatible target-block structure SHALL fail without overwriting the document.

#### Scenario: A concurrent unrelated change survives
- **WHEN** an image selection or unrelated field changes after the editor opens and the user saves a search-key edit
- **THEN** both the unrelated latest change and the search-key edit remain saved
- **AND** the user is not switched to another chat connection

#### Scenario: A touched value changed concurrently
- **WHEN** another writer changes a field targeted by the pending edit before Save
- **THEN** the editor reports a conflict without writing and allows the user to reload before retrying

#### Scenario: Malformed configuration
- **WHEN** the file contains invalid JSON or a target block has an incompatible structure
- **THEN** the editor reports a configuration error without resetting or replacing the file

#### Scenario: Save fails
- **WHEN** persistence fails
- **THEN** the editor does not report success or apply runtime changes and retains the draft for retry or cancel

### Requirement: Global configuration editing respects workspace and secret boundaries

Global editing SHALL use the host-owned workspace, mask credentials, and omit secret values from confirmations, transcript output, logs, and error messages. The editor SHALL retain remote-session/provider restrictions. A remote workspace alone SHALL NOT redirect edits to client-local files.

#### Scenario: Secret operations are explicit
- **WHEN** the user edits a credential
- **THEN** the UI distinguishes Keep, Replace, and Clear without saving a mask as the credential
- **AND** untouched credentials are not rewritten or copied from host environment values

#### Scenario: Server-owned configuration
- **WHEN** remote-session or remote-provider mode is active
- **THEN** the existing configuration-editor entry point refuses with an explanation before loading secret-bearing global settings

#### Scenario: Remote workspace only
- **WHEN** only remote-env is active and the user edits Web search settings
- **THEN** the editor reads and writes the owning remote workspace document rather than a client-local document
- **AND** Image generation remains subject to its existing unsupported-host restrictions
