import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { maxAttachmentBytes, maxAttachments, type AttachmentInfo } from "./protocol";

interface FilePart {
  name: string;
  bytes: Buffer;
  mediaType?: string;
  staged?: string;
}

function imageType(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (/^GIF8[79]a$/.test(bytes.toString("latin1", 0, 6))) return "image/gif";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
}

export class Attachments {
  private readonly parts = new Map<number, FilePart>();
  private nextId = 0;

  get size() { return this.parts.size; }

  list(): AttachmentInfo[] {
    return Array.from(this.parts, ([id, part]) => ({
      id, name: part.name, size: part.bytes.length,
      preview: part.mediaType ? `data:${part.mediaType};base64,${part.bytes.toString("base64")}` : undefined,
    }));
  }

  add(files: { name: string; bytes: ArrayBuffer }[]) {
    if (!Array.isArray(files) || files.length + this.parts.size > maxAttachments) {
      throw new Error(`Attach up to ${maxAttachments} files per message.`);
    }
    let size = 0;
    for (const part of this.parts.values()) size += part.bytes.length;
    const parts = files.map(file => {
      if (typeof file.name !== "string" || !(file.bytes instanceof ArrayBuffer)) throw new Error("Invalid attachment.");
      size += file.bytes.byteLength;
      if (size > maxAttachmentBytes) throw new Error("Attachments exceed 20 MiB.");
      const bytes = Buffer.from(file.bytes);
      return { name: file.name, bytes, mediaType: imageType(bytes) };
    });
    for (const part of parts) this.parts.set(++this.nextId, part);
  }

  restoreImages(images: { media_type: string; data: string }[]) {
    for (const image of images) {
      const id = ++this.nextId;
      this.parts.set(id, {
        name: `image-${id}.${image.media_type.split("/")[1]}`,
        mediaType: image.media_type,
        bytes: Buffer.from(image.data, "base64"),
      });
    }
  }

  remove(id: number) {
    this.parts.delete(id);
  }

  async prepare(ids: number[], directory?: string) {
    const images = [];
    const paths = [];
    for (const id of new Set(ids)) {
      const part = this.parts.get(id);
      if (!part) throw new Error("Attachments changed. Check the files before sending.");
      if (part.mediaType) {
        images.push({ media_type: part.mediaType, data: part.bytes.toString("base64") });
        continue;
      }
      if (!directory || !isAbsolute(directory)) throw new Error("No session directory is available for file attachments.");
      if (!part.staged) {
        // The extension host runs beside the daemon, even when the source file is local to the UI.
        const folder = await mkdtemp(join(await realpath(directory), "attachment-"));
        const name = part.name.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 200) || "file";
        const path = join(folder, name);
        await writeFile(path, part.bytes, { flag: "wx", mode: 0o600 });
        part.staged = path;
      }
      paths.push(part.staged);
    }
    return { images, paths };
  }
}
