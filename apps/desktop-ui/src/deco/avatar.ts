import { mediaUrl } from "../api";
import type { ConversationInfo } from "../types";

/**
 * 一个会话该用谁的头像：
 * - AI 会话 → 大肥鱼（dsh）
 * - 单聊 → 对端那台设备（user_id 由主机的装扮文档给出）
 * - 群聊 → 没有头像，继续用群图标
 */
export function avatarOwnerOf(
  item: Pick<ConversationInfo, "kind">,
  peerUserId?: string | null,
): string | null {
  if (item.kind === "ai") return "dsh";
  if (item.kind === "chat") return peerUserId ?? null;
  return null;
}

/** owner → 可直接放进 <img src> 的地址；没设置头像返回 null。 */
export function avatarUrlOf(owner: string | null, avatars: Record<string, string>): string | null {
  if (!owner) return null;
  const media = avatars[owner];
  return media ? mediaUrl(media) : null;
}

/**
 * v1.4 一个会话该显示的头像：本对话自己设了头像（avatarMediaId）就优先用它，
 * 否则退回全局（AI 会话 → 大肥鱼 dsh；单聊 → 对端设备；群聊 → 无头像）。
 */
export function conversationAvatarUrl(
  item: (Pick<ConversationInfo, "kind"> & { avatarMediaId?: string }) | null | undefined,
  avatars: Record<string, string>,
  peerUserId?: string | null,
): string | null {
  const custom = item?.avatarMediaId?.trim();
  if (custom) return mediaUrl(custom);
  if (!item) return null;
  return avatarUrlOf(avatarOwnerOf(item, peerUserId), avatars);
}

/** 居中裁成正方形并缩到 size，输出 JPEG 字节（头像统一走这里）。 */
export async function cropSquareJpeg(raw: Uint8Array, size = 256): Promise<Uint8Array> {
  const bitmap = await createImageBitmap(new Blob([raw as unknown as BlobPart]));
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("剪裁失败：拿不到画布");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(
    bitmap,
    Math.round((bitmap.width - side) / 2),
    Math.round((bitmap.height - side) / 2),
    side,
    side,
    0,
    0,
    size,
    size,
  );
  bitmap.close();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
  if (!blob) throw new Error("剪裁失败：编码没成功");
  return new Uint8Array(await blob.arrayBuffer());
}
