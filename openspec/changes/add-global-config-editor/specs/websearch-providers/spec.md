# Spec Delta

## ADDED Requirements

### Requirement: Workspace search configuration can be edited without exposing host secrets

Global settings SHALL offer the file's search provider preference and Brave, Exa, Parallel, and Tavily API keys. The form SHALL distinguish file values from host/environment overrides, preserve untouched values, and avoid offering obsolete runtime settings. Existing provider selection and fallback behavior SHALL remain unchanged.

#### Scenario: Environment override is present
- **WHEN** the host supplies a nonempty search value that overrides the file
- **THEN** the form edits the file value and identifies the host override without revealing its secret value
- **AND** saving does not copy the host credential into the file or claim the override was replaced

#### Scenario: Clear one file key
- **WHEN** the user explicitly clears the file's Exa key and confirms Save
- **THEN** only that file key is removed from the search settings
- **AND** other keys and the provider preference remain unchanged
- **AND** an overriding host Exa key, if present, remains effective after restart

#### Scenario: Automatic preference and legacy spelling
- **WHEN** the file uses `websearchProvider` and the user edits the provider preference
- **THEN** the form recognizes the legacy preference and saves the chosen preference under `provider` without leaving the old alias to reappear
- **AND** choosing automatic selection saves `auto` and preserves unrelated settings

### Requirement: Search configuration edits explain restart-only application

A saved global search edit SHALL NOT mutate an in-flight run, recreate its session, or claim immediate application. The completion message SHALL state that restarting or re-bootstrapping the host is required, including for clearing a credential. Model selection and same-process new conversations SHALL NOT be presented as applying the edit.

#### Scenario: Save while a session exists
- **WHEN** the user saves a different search key or provider during a session
- **THEN** the file contains the edit while the session retains its current tool configuration
- **AND** the completion message instructs restarting the host rather than using `/models` or starting a new conversation

#### Scenario: Restart after a saved search edit
- **WHEN** the host restarts with a saved global search edit
- **THEN** the existing per-field host-over-file precedence determines the effective tool configuration
