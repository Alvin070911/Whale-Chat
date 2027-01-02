import { createHash } from "node:crypto";
import { encodeSticker } from "../../src/sticker/format";
import type { ConversationInfo, Payload, WhaleMessage } from "../../src/types";

export const FIXED_NOW = new Date(2027, 0, 2, 20, 0, 0).getTime();
export const DAY1_TS = new Date(2027, 0, 2, 9, 5, 0).getTime();
export const DAY1_LATE_TS = new Date(2027, 0, 2, 9, 6, 0).getTime();
export const DAY0_TS = new Date(2027, 0, 1, 23, 30, 0).getTime();
export const OLD_TS = new Date(2026, 11, 31, 10, 0, 0).getTime();

export function pngBytes(seed = 1): Uint8Array {
  const bytes = new Uint8Array(16);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (let index = 8; index < bytes.length; index += 1) bytes[index] = (seed + index) & 0xff;
  return bytes;
}

export function gifBytes(seed = 2): Uint8Array {
  return new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, seed & 0xff, 0x00, 0x01, 0x00]);
}

export function webpBytes(seed = 3): Uint8Array {
  const bytes = new Uint8Array(16);
  bytes.set([0x52, 0x49, 0x46, 0x46, 0x08, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
  bytes[12] = 0x56;
  bytes[13] = 0x50;
  bytes[14] = 0x38;
  bytes[15] = seed & 0xff;
  return bytes;
}

export function wstkBytes(inner: Uint8Array = pngBytes(7)): Uint8Array {
  return encodeSticker({ kind: "static", mime: "image/png", bytes: inner });
}

export function mediaIdOf(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

let nextSeq = 1;
export function makeMessage(partial: Partial<Omit<WhaleMessage, "payload">> & { payload: Payload; ts?: number }): WhaleMessage {
  return {
    id: partial.id ?? "m" + nextSeq,
    chatId: partial.chatId ?? "chat",
    sender: partial.sender ?? "pc",
    ts: partial.ts ?? DAY1_TS,
    seq: partial.seq ?? nextSeq++,
    status: partial.status ?? "read",
    type: partial.type ?? partial.payload.type ?? "text",
    payload: partial.payload,
    ...(partial.replyTo ? { replyTo: partial.replyTo } : {}),
    ...(partial.senderId ? { senderId: partial.senderId } : {}),
  };
}

export function makeConversation(title = "测试会话"): ConversationInfo {
  return { id: "chat", title, kind: "chat", role: "", updatedAt: FIXED_NOW };
}
