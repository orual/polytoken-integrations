# Integration scope

Preserve the capabilities of the systems being connected. Don't narrow the requested feature in the name of security without identifying a concrete threat, who can trigger it, and what harm the proposed restriction prevents. Protect the relevant boundary directly. If that would remove a user-facing capability, explain the trade-off and get the user's decision first.

For example, keep the ACP executable and arguments under operator control. Model IDs and effort levels are protocol data, not commands. Discover them from the agent, forward the user's selection, and report upstream errors. Don't substitute a hardcoded allowlist or silently fall back to a default.

Test the ordinary workflow with a non-default selection. A successful default-only smoke test does not establish feature parity.
