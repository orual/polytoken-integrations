// Opaque daemon identifiers. The field they came from, not a UUID format,
// determines what each value can identify.
declare const identity: unique symbol;
type Id<Kind extends string> = string & { readonly [identity]: Kind };

export type SessionId = Id<"session">;
export type PromptId = Id<"prompt">;
export type QueueItemId = Id<"queue-item">;
export type QueueRevision = Id<"queue-revision">;
export type HistoryRevision = Id<"history-revision">;
