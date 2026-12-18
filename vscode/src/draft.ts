import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";
import { Attachments } from "./attachments";
import type { Excerpt } from "./selection";
import type { QueueItemId } from "./identity";

interface DraftParts {
  files: { name: string; bytes: Buffer }[];
  excerpts: Excerpt[];
}

interface QueuedDraft extends DraftParts {
  epoch: string;
  text: string;
}

// The key travels with the serialized VS Code tab, not the daemon session.
// A second client opening the same conversation gets a separate draft.
export class Draft {
  readonly attachments = new Attachments();
  readonly excerpts = new Map<number, Excerpt>();
  readonly queued = new Map<QueueItemId, QueuedDraft>();
  private readonly key: Buffer;
  private readonly file: string;
  private readonly owner: Buffer;
  private pending = Promise.resolve();
  private nextId = 0;
  private saved = false;

  constructor(private readonly directory: string, project: string, session: string, savedKey?: string) {
    this.key = savedKey && /^[\w-]{43}$/.test(savedKey) ? Buffer.from(savedKey, "base64url") : randomBytes(32);
    this.owner = Buffer.from(JSON.stringify([project, session]));
    const id = createHash("sha256").update(this.key).update(this.owner).digest("hex");
    this.file = join(directory, id);
  }

  get recoveryKey() {
    return this.saved ? this.key.toString("base64url") : undefined;
  }

  attach(part: Excerpt) {
    this.excerpts.set(++this.nextId, part);
  }

  async restore() {
    const data = await readFile(this.file);
    const decipher = createDecipheriv("aes-256-gcm", this.key, data.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(this.owner);
    decipher.setAuthTag(data.subarray(12, 28));
    const plain = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
    const draft: DraftParts & { queued?: Map<QueueItemId, QueuedDraft> } = deserialize(plain);
    for (const [id, item] of draft.queued ?? []) this.queued.set(id, item);
    this.restoreParts(draft);
    this.saved = true;
  }

  restoreParts(draft: DraftParts) {
    this.attachments.add(draft.files.map(({ name, bytes }) => ({ name, bytes: Uint8Array.from(bytes).buffer })));
    for (const part of draft.excerpts) this.attach(part);
  }

  save() {
    const files = this.attachments.draftFiles();
    const excerpts = [...this.excerpts.values()];
    const queued = new Map(this.queued);
    if (!files.length && !excerpts.length && !queued.size) return this.clear();
    // Serialize mutations so a slow upload cannot resurrect a removed attachment.
    return this.enqueue(async () => {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
      cipher.setAAD(this.owner);
      const encrypted = cipher.update(serialize({ files, excerpts, queued }));
      const final = cipher.final();
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const temp = `${this.file}.${nonce.toString("hex")}`;
      try {
        await writeFile(temp, Buffer.concat([nonce, cipher.getAuthTag(), encrypted, final]), { mode: 0o600, flag: "wx" });
        await rename(temp, this.file);
        this.saved = true;
      } finally {
        await rm(temp, { force: true });
      }
    });
  }

  clear() {
    return this.enqueue(async () => {
      this.saved = false;
      await rm(this.file, { force: true });
    });
  }

  private enqueue(write: () => Promise<void>) {
    const result = this.pending.then(write);
    this.pending = result.catch(() => { this.saved = false; });
    return result;
  }
}
