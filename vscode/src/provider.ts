export type ProviderNotice = { level: "error" | "warning"; text: string };

// Provider messages can contain response bodies, signed URLs and credentials.
// Keep only classifications, HTTP status and retry timing.
function cause(error: Record<string, unknown>): string {
  const upstream = error.upstream as { http_status?: number } | undefined;
  const summary = typeof error.message === "string" ? error.message : "";
  const status = upstream?.http_status ?? summary.match(/(?:http(?: status)?[ _]|status(?: code)?:? |\): )([45]\d\d)\b/i)?.[1];
  const http = status && /^[45]\d\d$/.test(String(status)) ? ` (HTTP ${status})` : "";
  const label = (value: unknown) => typeof value === "string" && /^[a-z][a-z0-9_]{1,48}$/.test(value)
    ? value.replaceAll("_", " ") : undefined;
  const kind = error.type === "transport" ? label(error.kind) ?? "transport error" :
    error.type === "other" ? label(error.code) ?? "request failed" :
    error.type === "auth_failed" ? "authentication failed" :
    label(error.type) ?? "request failed";
  const causes = error.code === "model_group_exhausted" ? [
    [/auth(?:entication)? failed/i, "authentication failed"],
    [/rate.limit/i, "rate limited"],
    [/quota.exhausted/i, "quota exhausted"],
    [/model.not.found/i, "model not found"],
    [/timed? ?out/i, "timeout"],
    [/context.too.large/i, "context too large"],
  ] as const : [];
  const details = causes.filter(([pattern]) => pattern.test(summary)).map(([, reason]) => reason);
  const wait = typeof error.retry_after_seconds === "number" && error.retry_after_seconds > 0
    ? ` · retry after ${error.retry_after_seconds}s` : "";
  return `${kind}${details.length ? ` · ${details.join(", ")}` : ""}${http}${wait}`;
}

export function providerNotice(event: Record<string, unknown>): ProviderNotice | undefined {
  const delay = event.remaining_ms ?? event.delay_ms;
  const seconds = typeof delay === "number" ? Math.ceil(delay / 1000) : undefined;
  switch (event.type) {
    case "model_error": {
      const error = event.error;
      if (!error || typeof error !== "object") return { level: "error", text: "Provider request failed" };
      const data = error as Record<string, unknown>;
      if (data.type === "canceled") return;
      return { level: "error", text: `Provider error: ${cause(data)}` };
    }
    case "retry_wait": {
      const reason = cause({ type: event.error_type, message: event.error_summary });
      const count = typeof event.attempt === "number" && typeof event.max_retries === "number"
        ? ` ${event.attempt}/${event.max_retries}` : "";
      return { level: "warning", text: `Provider retry${count}${seconds ? ` in ${seconds}s` : ""} · ${reason}` };
    }
    case "provider_cooldown_wait":
      return { level: "warning", text: `Provider cooldown${seconds ? ` · ${seconds}s remaining` : ""}` };
    case "harness_error":
      return { level: "error", text: "Polytoken stopped retrying after repeated failures. Check the session log." };
  }
}
