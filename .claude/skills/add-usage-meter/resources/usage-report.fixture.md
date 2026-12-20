# usage-report.fixture.jsonl: what was changed from the capture

The fixture is Claude Code 2.1.353's reply to
`claude -p "/usage" --output-format stream-json --verbose --no-session-persistence`, run by
`cmd.exe` from the task's own folder and piped into `wsl.exe`, captured on the WSL side
(2026-12-19). The capture had no byte-order mark and LF line ends, one event per line; the fixture
keeps both. Values below were replaced by made-up ones of the same shape. Everything else is as
captured.

Events kept: the `system`/`init` event, the `assistant` event carrying `usage_report`, and the
`result` event. Dropped: four `system` hook events (`hook_started`, `hook_response`) from the
capturing user's own hooks.

Replaced:

- `init.cwd`: the user name in the Windows profile path (`C:\Users\owner\usage-meter`).
- `session_id` and `uuid` on all three events: made-up UUIDs.
- `assistant.message.id`: `msg_` and zeros.
- The reply text's "What's contributing to your usage?" section, in `message.content[0].text`,
  `local_command_source` and `result.result`: a short made-up section. The two "Current week"
  lines are as captured.
- `usage_report.session.total_cost_usd`: 3.17 (was 0).
- `usage_report.rate_limits.extra_usage.monthly_limit` and `.used_credits`: 4200 and 1337.
- `result.credential_expires_at`: `2027-01-01T00:00:00.000Z`.

`init` keys removed (the user's tools, connectors, plugins, skills, paths and startup timings):
`tools`, `mcp_servers`, `permissionMode`, `slash_commands`, `terminal_slash_commands`,
`output_style`, `agents`, `skills`, `plugins`, `capabilities`, `analytics_disabled`,
`product_feedback_disabled`, `served_by_anthropic`, `sandbox_enabled`, `memory_paths`,
`original_cwd`, `additional_directories`, `messaging_socket_path`, `fast_mode_state`,
`fast_mode_disabled_reason`, `per_turn_effort_active`, `ultrathink_available`,
`ultrathink_typed_raises`, `view_mode`, `powershell_path`, `startup_timing`, `written_at`.

Kept as captured: both weekly rows (percent, reset, scope), the result's turn, cost and token
counts (all zero, so no spend was seen; the count leaves out helper calls outside the query, so
zero does not prove there was none), and the timestamps.
