# Changelog

All notable changes to the Kiro VS Code Extension will be documented in this file.

## [0.3.2] — 2026-12-30

### Fixed

- Model picker on Kiro CLI 3 now receives the full account catalog. The extension listens for late `config_option_update` notifications after `session/load` and `session/new`, instead of leaving the header on the Auto placeholder.

## [0.3.1] — 2026-12-28

### Fixed

- CLI 3.14 exited immediately with code 2 because the ACP process was started as `kiro-cli acp acp --agent-engine=v3`. The server now starts as `kiro-cli acp --agent-engine=v3`.
- Restoring a saved CLI 2 session id on a V3 server no longer blocks opening the chat.

## [0.3.0] — 2026-12-20

### Added

- Kiro CLI 3 support: the extension runs `kiro-cli acp --agent-engine=v3` when the installed CLI is 3.x, negotiates ACP protocol version 1, and merges V3 `session/list` results with legacy CLI 2 chats from `~/.kiro/sessions/cli/`. Legacy chats are labeled **CLI 2 (terminal)**; selecting one on a V3 server shows `kiro-cli --v2 --resume-id <id>` instead of loading in the panel.

## [0.2.0] — 2026-12-13

### Added

- Session picker in the chat header. It lists previous chats for the open workspace and opens one through `session/load`, replaying that chat's history.
- Reopening the chat panel redraws the transcript of the session that is still running.
- After VS Code restarts, the chat reloads the last session so the on-screen history matches the model context.

### Fixed

- Session picker on CLI 2.x showed only New chat and Current chat. When `session/list` returns nothing, previous chats are read from `~/.kiro/sessions/cli/` for the open workspace. Choosing one still opens it through `session/load`.
- Closing the chat kept the CLI session and its context, but the panel came back empty.
- Start Spec did nothing while the chat panel had focus. The name and description fields closed immediately. They stay open until you confirm or cancel. If the command fails, the error shows in the chat.

### Changed

- The trash button starts a new chat. It clears the screen and opens a new CLI session, so the model context resets with it.
- Header tooltips name the two actions: Start Spec, and New chat.
- Spec and New chat use theme-colored icons, so they stay readable in a dark theme.
- Extension tests launch the installed Cursor app instead of downloading VS Code.

## [0.1.4] — 2026-11-09

### Fixed

- Model picker reads the live catalog from `session/new` `models.availableModels`. The old dropdown was a hardcoded list that stopped at Claude Opus 4.6 and used model ids the CLI does not accept.
- Selecting a model uses `session/set_model` on CLI 2.x, which has no `session/set_config_option`.

## [0.1.3] — 2025-04-24

### Added

- Enhanced spec workflow with input dialogs for name/description, collision detection, and .bak backup
- Interactive spec phase bar with 💾 Save, ✅ Save & Continue, and ✕ Cancel buttons
- Phase prompts instruct AI not to create files — content captured and saved by the extension
- 📋 Start Spec button in chat header for quick access
- Context usage indicator (circular ring) showing model context window consumption
- 🗑 Clear chat button in header
- Auto-reconnect with exponential backoff (3 attempts: 2s, 4s, 8s) on unexpected CLI exit
- Custom extension icon

### Fixed

- Spec prompts no longer prepend editor context (dedicated handleSpecPrompt method)
- Chat panel auto-opens when starting a spec workflow
- Spec content properly captured from streaming responses and saved to .kiro/specs/

### Changed

- Updated extension description to clarify it's a UI wrapper for the Kiro CLI
- Rewrote README with prominent prerequisites section and troubleshooting guide

## [0.1.2] — 2025-04-24

### Changed

- Updated extension description to clarify it's a UI wrapper for the Kiro CLI
- Rewrote README with prominent prerequisites section, install steps, and troubleshooting guide

## [0.1.1] — 2025-04-24

### Fixed

- Editor context not sent when the chat panel has focus. The extension now tracks the last active text editor so file context is always included in prompts, even when the webview input is focused.

## [0.1.0] — 2025-04-23

### Added

- AI chat panel with streaming Markdown responses, syntax-highlighted code blocks, and copy-to-clipboard buttons
- Editor context awareness — active file and selected code sent with prompts automatically
- Tool call status indicators showing agent activity (file reads, writes, shell commands)
- Model selector dropdown in the chat header to switch between available AI models
- Spec workflow management for structured feature development (requirements → design → tasks)
- Integrated login flow — authenticate directly from VS Code without switching to a terminal
- CLI discovery with shell profile sourcing (~/.zshrc, ~/.bashrc, etc.) for non-standard PATH setups
- Workspace file refresh after CLI operations so VS Code picks up agent-created files
- Session error detection with friendly messages and one-click CLI restart
- Status bar context key reflecting CLI connection state (active/inactive)
- Activity Bar icon and editor title button for quick access to the chat panel
- System messages in chat for status updates (auth, model changes, restarts)
- Retry action on failed prompts with stored message replay

### Commands

- `Kiro: Open Chat` — Open the AI chat panel
- `Kiro: Start Spec` — Start a spec workflow
- `Kiro: Restart CLI` — Restart the CLI process (with auth check and auto-login)
- `Kiro: Login` — Authenticate with the Kiro CLI
