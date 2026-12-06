---
name: context-optimizer
description: Open the interactive Context Monitor side panel or audit Antigravity context usage, MCP tool overhead, prompt cache hit rate, and token-saving strategies. Use when the user asks to check context usage, monitor quota, reduce token consumption, or open the Context Monitor UI.
---

# Context Optimizer & Monitor

You have access to the `context-monitor_monitor` MCP server with an interactive side-pane UI (`open_context_monitor`) and telemetry tools (`get_context_snapshot`, `build_handoff_prompt`).

## When to use

1. **Open the Context Panel**: When the user asks to open/show the Context Monitor, check context usage visually, or track tokens/quota in the side pane, call `open_context_monitor` with `{}` (it opens in the Antigravity auxiliary side pane).
2. **Audit & Optimize Context**: When the user asks how to work more efficiently or save tokens/quota:
   - Call `get_context_snapshot` to inspect exact `input_tokens`, `cache_read_tokens`, `output_tokens`, `cacheHitPct`, heavy steps, MCP instructions overhead, and active memory/rule files.
   - Give concrete, data-backed recommendations:
     - If `usedPct >= 65%`, suggest `/compact` or generating a handoff prompt (`build_handoff_prompt`) to start a fresh 1% context chat.
     - If `cacheHitPct < 50%`, remind the user not to toggle plugins/rules mid-session so prompt prefix caching stays intact.
     - If any MCP server has heavy `instructions.md` (`> 2K` tokens) and isn't needed for the current task, suggest disabling its plugin temporarily.
     - If `heavySteps` shows huge `read_file` or `run_command` outputs, remind to use targeted `StartLine`/`EndLine` reads and filtered command outputs.
3. **Never waste tokens**: Keep your audit concise and actionable.
