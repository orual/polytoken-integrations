import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";

// Polytoken 0.10.3 publishes /sync.notification_count on worker completion
// but not every drain. The daemon atomically replaces its local queue file.
export async function notificationCount(directory: string | undefined, sessionId: string): Promise<number | undefined> {
  if (!directory || !isAbsolute(directory) || basename(directory) !== sessionId) return;
  try {
    const file = await open(join(directory, "log.jsonl.notifications"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return;
      const items: unknown = JSON.parse(await file.readFile("utf8"));
      if (Array.isArray(items) && items.every(item => item?.id != null && item.notification_type != null)) {
        return items.length;
      }
    } finally {
      await file.close();
    }
  } catch {
    // A missing or unreadable mirror cannot confirm a count.
  }
}
