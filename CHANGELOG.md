# Changelog

## 0.1.0

- Initial release.
- `context_window` tool reporting tokens used, context window size, remaining
  tokens/percentage, and configured reminder thresholds.
- `/context-window` command showing the same information to the user.
- Automatic threshold reminders injected at `before_agent_start` and `turn_end`,
  with re-arming after usage drops (e.g. after compaction).
- Configurable via `config.json` (or `CONTEXT_WINDOW_CONFIG`) with per-threshold
  messages and `{tokens}`, `{contextWindow}`, `{remaining}`, `{percent}`
  placeholders.
