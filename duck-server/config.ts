import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

export const REPO_ROOT = resolve(HERE, "..");
export const DATA_DIR = process.env.DUCK_DATA_DIR ? resolve(process.env.DUCK_DATA_DIR) : join(HERE, "data");
export const OUT_DIR = join(DATA_DIR, "out");
export const COOKIE_PATH = process.env.DUCK_COOKIES ? resolve(process.env.DUCK_COOKIES) : join(DATA_DIR, "cookies.json");
export const CHAT_STATE_PATH = join(DATA_DIR, "ultra-chat.json");
