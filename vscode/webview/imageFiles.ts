import { imageType } from "../src/imageType";
import { maxFileImageBytes, type AttachmentInfo } from "../src/protocol";

async function resize(source: ImageBitmap | HTMLImageElement, type: string) {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Image resizing is unavailable.");
  // Bound canvas memory on phones. WebP keeps transparency; browsers without
  // a WebP encoder return PNG instead.
  let scale = Math.min(1, 4096 / Math.max(source.width, source.height));
  try {
    for (;;) {
      canvas.width = Math.max(1, Math.round(source.width * scale));
      canvas.height = Math.max(1, Math.round(source.height * scale));
      context.imageSmoothingQuality = "high";
      context.drawImage(source, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>(resolve =>
        canvas.toBlob(resolve, type === "image/jpeg" ? type : "image/webp", 0.9));
      if (!blob) throw new Error("Could not encode the resized image.");
      if (blob.size <= maxFileImageBytes) return blob;
      scale *= 0.9 * Math.sqrt(maxFileImageBytes / blob.size);
    }
  } finally {
    canvas.width = canvas.height = 0;
  }
}

export async function clientFile(file: File, resizing: () => void) {
  if (file.size > maxFileImageBytes) {
    const type = imageType(new Uint8Array(await file.slice(0, 12).arrayBuffer()));
    if (type) {
      resizing();
      const bitmap = await createImageBitmap(file);
      try {
        const blob = await resize(bitmap, type);
        const name = file.name.replace(/\.[^.]+$/, "") + "." + blob.type.slice(6);
        return { name, bytes: await blob.arrayBuffer() };
      } finally {
        bitmap.close();
      }
    }
  }
  return { name: file.name, bytes: await file.arrayBuffer() };
}

// Workspace-host files already have previews in the webview. Only send back
// replacements for images that exceed file_read's limit.
export async function resizeHostImages(files: AttachmentInfo[], resizing: (name: string) => void) {
  const resized = [];
  for (const file of files) {
    if (!file.preview || file.size <= maxFileImageBytes) continue;
    resizing(file.name);
    const image = new Image();
    image.src = file.preview;
    await image.decode();
    const blob = await resize(image, file.preview.split(";", 1)[0].slice(5));
    resized.push({ id: file.id, bytes: await blob.arrayBuffer() });
  }
  return resized;
}
