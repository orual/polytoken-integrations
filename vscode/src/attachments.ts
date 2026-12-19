import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { maxAttachmentBytes, maxAttachments, maxFileImageBytes, type AttachmentInfo } from "./protocol";
import { imageType } from "./imageType";
import { attachmentHeading } from "./stagedFiles";
import type { PromptImage } from "../native";

interface FilePart {
  name: string;
  bytes: Buffer;
  mediaType?: string;
  staged?: string;
}

function stagedName(name: string, mediaType?: string) {
  const safe = name.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "") || "file";
  // file_read recognises images by extension, even for nameless clipboard data.
  const extension = mediaType ? `.${mediaType.slice(6)}` : safe.match(/\.[a-zA-Z0-9]{1,16}$/)?.[0] ?? "";
  return safe.replace(/\.[a-zA-Z0-9]{1,16}$/, "").slice(0, 200 - extension.length) + extension;
}

export class Attachments {
  private readonly parts = new Map<number, FilePart>();
  private nextId = 0;

  get size() { return this.parts.size; }

  draftFiles() {
    // Staged paths are delivery state, not part of the original attachment.
    return Array.from(this.parts.values(), ({ name, bytes }) => ({ name, bytes }));
  }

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

  restoreImages(images: PromptImage[]) {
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

  async prepare(ids: number[], directory?: string, prompt = "", resized: { id: number; bytes: ArrayBuffer }[] = []) {
    const images: PromptImage[] = [];
    const paths: string[] = [];
    const files = [];
    // /prompt has a 2 MiB JSON body limit. Reserve space for staged paths and framing.
    let remaining = 2 * 1024 * 1024 - 64 * 1024 - Buffer.byteLength(JSON.stringify(prompt));
    for (const id of new Set(ids)) {
      const part = this.parts.get(id);
      if (!part) throw new Error("Attachments changed. Check the files before sending.");
      files.push({ name: part.name, bytes: part.bytes });
      const encodedSize = 4 * Math.ceil(part.bytes.length / 3);
      if (part.mediaType && encodedSize <= remaining) {
        remaining -= encodedSize;
        images.push({ media_type: part.mediaType, data: part.bytes.toString("base64") });
        continue;
      }
      if (!directory || !isAbsolute(directory)) throw new Error("No session directory is available for file attachments.");
      if (!part.staged) {
        // The extension host runs beside the daemon, even when the source file is local to the UI.
        let { bytes, mediaType } = part;
        if (mediaType && bytes.length > maxFileImageBytes) {
          const replacement = resized.find(image => image.id === id);
          if (!(replacement?.bytes instanceof ArrayBuffer) || replacement.bytes.byteLength > maxFileImageBytes) {
            throw new Error(`Could not resize ${part.name}.`);
          }
          bytes = Buffer.from(replacement.bytes);
          mediaType = imageType(bytes);
          if (!mediaType) throw new Error(`Invalid resized image: ${part.name}.`);
        }
        const folder = await mkdtemp(join(await realpath(directory), "attachment-"));
        const path = join(folder, stagedName(part.name, mediaType));
        await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
        part.staged = path;
      }
      paths.push(part.staged);
    }
    const references = paths.map(path => JSON.stringify(path)).join("\n");
    const content = [prompt, references && attachmentHeading + references]
      .filter(Boolean).join("\n\n");
    return { images, paths, content, files };
  }
}
