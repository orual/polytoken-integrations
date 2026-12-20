---
name: polytoken-acp
description: Polytoken agent.
mainAgent: true
subagent: false
excludeDefaultComponents: true
inheritMcp: true
tools: []
---

Use direct `mcp_polytoken_…` tools when available. For other tools supplied by Polytoken, use `call_mcp_tool` with `ServerName: "polytoken"` and the exact Polytoken `ToolName`, including any `mcp__` prefix. The server names in Polytoken's instructions refer to its own connections; this bridge exposes those tools through `polytoken`.
