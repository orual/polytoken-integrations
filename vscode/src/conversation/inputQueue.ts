import type { QueueItemId, QueueRevision } from "../identity";
import { record } from "../protocol";

export interface InputQueue {
  revision: QueueRevision;
  items: { id: QueueItemId; preview: string; images: number }[];
  canWithdraw: boolean;
}

// Polytoken 0.10.3 can retain drained IDs in /sync across later turns. Live
// events take precedence. On attach only infer ordering from UUIDv7 timestamps,
// never from prompt text or the random bits within the same millisecond.
function uuidTime(id: unknown) {
  if (typeof id !== "string" || !/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(id)) return;
  return parseInt(id.slice(0, 13).replace("-", ""), 16);
}

export class QueueEvents {
  private readonly items = new Map<QueueItemId, boolean>();

  observe(event: Record<string, unknown>) {
    if (event.subagent_handle) return;
    switch (event.type) {
      case "pending_turn_input_queued":
      case "pending_turn_input_dequeued":
        if (typeof event.item_id === "string") this.items.set(event.item_id as QueueItemId, event.type === "pending_turn_input_queued");
        break;
      case "pending_turn_input_drained":
      case "pending_turn_input_discarded":
        if (Array.isArray(event.item_ids)) {
          for (const id of event.item_ids) if (typeof id === "string") this.items.set(id as QueueItemId, false);
        }
        break;
      case "session_idle":
        this.items.clear();
        break;
    }
  }

  pending(id: QueueItemId) { return this.items.get(id); }
}

export function inputQueue(sync: Record<string, unknown>, events?: QueueEvents): InputQueue | undefined {
  const queue = sync.queue;
  if (!record(queue) || !Array.isArray(queue.items) || !queue.items.length) return;
  if (!record(sync.turn) || sync.turn.phase === "idle") return;
  const started = uuidTime(sync.turn.prompt_id);
  const items: InputQueue["items"] = [];
  const seen = new Set<string>();
  let incomplete = false;
  for (const [index, item] of queue.items.entries()) {
    if (!record(item) || typeof item.queue_item_id !== "string" || !item.queue_item_id || seen.has(item.queue_item_id)) {
      console.warn(`Polytoken: invalid queue item at index ${index}`);
      incomplete = true;
      continue;
    }
    const id = item.queue_item_id as QueueItemId;
    seen.add(id);
    const queued = uuidTime(id);
    const admittedThisTurn = started !== undefined && queued !== undefined && queued > started;
    if (!(events?.pending(id) ?? admittedThisTurn)) continue;
    if (typeof item.content_preview !== "string" || typeof item.image_count !== "number") {
      console.warn(`Polytoken: incomplete queue item at index ${index}`);
      incomplete = true;
    }
    items.push({ id, preview: typeof item.content_preview === "string" ? item.content_preview : "Preview unavailable",
      images: typeof item.image_count === "number" ? item.image_count : 0 });
  }
  if (!items.length || typeof queue.revision !== "string") return;
  const canWithdraw = !incomplete && items.at(-1)?.id === queue.items.at(-1)?.queue_item_id &&
    record(sync.actions) && sync.actions.can_dequeue_newest === true;
  return { revision: queue.revision as QueueRevision, items, canWithdraw };
}
