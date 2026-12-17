declare const Host: {
  inputString(): string;
  outputString(value: string): void;
};

// Keep the reply in the recorded tool call. Only the consuming client knows
// which comments were submitted in this session, so don't claim delivery here.
export function reply(): number {
  const input = JSON.parse(Host.inputString());
  if (typeof input?.comment_id !== "string" || !/^c_[a-f0-9]{16}$/.test(input.comment_id)) {
    Host.outputString(JSON.stringify({ ok: false, error: "Copy the comment_id from the submitted comment." }));
  } else if (typeof input.message !== "string" || !input.message.trim() || input.message.length > 4096) {
    Host.outputString(JSON.stringify({ ok: false, error: "Supply a non-empty reply of at most 4096 characters." }));
  } else {
    Host.outputString(JSON.stringify({ ok: true, data: { comment_id: input.comment_id } }));
  }
  return 0;
}
