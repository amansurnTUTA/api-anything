import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { OUT_DIR } from "./config.js";

export { OUT_DIR };

export function cleanupFile(path?: string) {
  if (!path) return;
  try {
    rmSync(path, { force: true });
  } catch {}
}

export function mimeToExt(mime: string) {
  const m = mime.toLowerCase();
  if (m === "image/jpeg" || m === "image/jpg") return "jpg";
  if (m === "image/png") return "png";
  if (m === "image/webp") return "webp";
  if (m === "image/gif") return "gif";
  if (m === "image/bmp") return "bmp";
  if (m === "image/tiff") return "tiff";
  return "img";
}

export function saveUpload(bytes: Buffer, mime: string) {
  mkdirSync(OUT_DIR, { recursive: true });
  const path = join(OUT_DIR, `upload-${Date.now()}-${randomUUID()}.${mimeToExt(mime)}`);
  writeFileSync(path, bytes);
  return path;
}

export function toWebp(inputArg: string) {
  const input = resolve(inputArg);
  if (!existsSync(input)) throw new Error(`input image not found: ${input}`);
  if (statSync(input).size === 0) throw new Error(`input image is empty: ${input}`);
  if (extname(input).toLowerCase() === ".webp") {
    return { path: input, mime: "image/webp", converted: false };
  }
  mkdirSync(OUT_DIR, { recursive: true });
  const out = join(OUT_DIR, `.input-${Date.now()}-${randomUUID()}.webp`);
  const py = [
    "from PIL import Image, ImageOps",
    "Image.MAX_IMAGE_PIXELS = 50000000",
    `im = ImageOps.exif_transpose(Image.open(${JSON.stringify(input)}))`,
    "if im.mode != 'RGB': im = im.convert('RGB')",
    `im.save(${JSON.stringify(out)}, 'WEBP', quality=80)`,
  ].join("\n");
  const r = spawnSync("python3", ["-c", py], { encoding: "utf8" });
  if (r.error) throw new Error(`python3 failed for WebP conversion: ${r.error.message}`);
  if (r.status !== 0 || !existsSync(out) || statSync(out).size === 0) {
    throw new Error(`WebP conversion failed (Pillow required): ${(r.stderr || "").trim().slice(0, 300)}`);
  }
  return { path: out, mime: "image/webp", converted: true };
}
