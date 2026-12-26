# Pi Context Window Extension

A small [Pi](https://pi.dev) extension that reports the active model's context-window usage and automatically injects reminder prompts as usage approaches the limit.

## Features

- **Custom tool: `context_window`** — lets the model ask for current token usage, context window size, remaining tokens/percentage, and threshold status.
- **Command: `/context-window`** — shows the same information to the user.
- **Threshold reminders** — injects a custom message into the conversation when configured context-usage percentages are reached.

## Files

```text
context_window/
├── index.ts       # Extension entry point
├── config.json    # Threshold and behavior configuration
├── package.json   # Pi package manifest
├── test.mjs       # Smoke tests (run with `npm test`)
├── CHANGELOG.md
├── LICENSE
└── README.md
```

## Tests

```bash
npm test
```

The tests load the extension with a mock `ExtensionAPI` and exercise tool output,
threshold lifecycle (fire, dedup, re-arm), and error handling. They reuse the
jiti/typebox toolchain from pi's managed install, so pi must be installed.

## Install / load

Load it directly for one run:

```bash
pi -e ./context_window
```

Or install it as a local package:

```bash
pi install ./context_window
```

You can also copy or symlink the directory into `~/.pi/agent/extensions/context_window` for auto-discovery.

## Configuration

By default the extension reads `config.json` next to `index.ts`. Set `CONTEXT_WINDOW_CONFIG` to use a different path:

```bash
CONTEXT_WINDOW_CONFIG=/path/to/context-window.json pi -e ./context_window
```

```json
{
  "enabled": true,
  "display": false,
  "thresholds": [
    {
      "percent": 70,
      "message": "Context window is at {percent} ({tokens}/{contextWindow} tokens). Start wrapping up or plan to summarize/compact soon."
    },
    {
      "percent": 85,
      "message": "Context window is at {percent} ({tokens}/{contextWindow} tokens, {remaining} remaining). Avoid starting large new work; finish the current task, compact, or hand off."
    }
  ]
}
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable automatic threshold reminder messages. The tool and command still work when disabled. |
| `display` | boolean | `false` | Whether injected reminders are also displayed in the TUI transcript. They are always sent to the model. |
| `thresholds` | array | `[]` | Reminder thresholds. Each entry requires a unique `percent` (`> 0` and `<= 100`) and a non-empty `message`. |

Message placeholders:

- `{tokens}` — estimated tokens currently in context
- `{contextWindow}` — active model's context window size
- `{remaining}` — remaining tokens
- `{percent}` — current usage percentage (one decimal place)

## Threshold behavior

- Thresholds fire once when usage reaches or crosses them.
- If usage jumps across several thresholds at once, only the highest reached threshold's reminder is injected.
- Thresholds re-arm if usage drops below them again (for example, after compaction).
- Reminders are checked at the start of a run (`before_agent_start`, useful for resumed sessions) and at the end of each turn (`turn_end`, catching usage growth during tool loops).

## Limitations

Pi does not currently expose a context-usage environment variable to shell tools. This extension obtains usage through Pi's extension API (`ctx.getContextUsage()`), so it works inside the Pi process but not in standalone shell commands.
