import { useRef, useState } from "react";
import { api, mediaUrl, type DiaryEntry, type DiaryMedia } from "../api";
import { formatDateCN, todayStr, weekdayCN } from "../calendar-util";
import { CloseIcon, FileIcon, ImageIcon, PaperclipIcon, SmileIcon, TrashIcon, WhaleLogo } from "../Icons";
import { StickerView } from "../sticker/StickerView";

/** 日历页的日记区复用件：写日记（文字/心情/图片/表情包/文件）与日记卡片。 */

/** 每天可选的几个心情（存中文短词，插件那边写日记也用同一套字）。 */
export const MOODS: { id: string; emoji: string }[] = [
  { id: "开心", emoji: "😊" },
  { id: "平静", emoji: "😌" },
  { id: "想你", emoji: "🥰" },
  { id: "累", emoji: "😮‍💨" },
  { id: "困", emoji: "🥱" },
  { id: "难过", emoji: "😢" },
  { id: "生气", emoji: "😤" },
  { id: "兴奋", emoji: "🤩" },
];

/** 心情 → emoji；不是预设里的词就给个中性脸。 */
export function moodEmoji(mood?: string): string {
  if (!mood) return "";
  return MOODS.find((item) => item.id === mood)?.emoji ?? "🙂";
}

function bytesLabel(size?: number): string {
  if (!size) return "";
  if (size < 1024) return size + " B";
  if (size < 1048576) return (size / 1024).toFixed(0) + " KB";
  return (size / 1048576).toFixed(1) + " MB";
}

/** 图片附件：加载失败就退回成文件行，别显示破图。 */
function DiaryImage({ mediaId, name, onPreview }: { mediaId: string; name?: string; onPreview: (url: string) => void }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <a className="diary-file" href={mediaUrl(mediaId)} target="_blank" rel="noreferrer">
        <FileIcon size={15} />
        <span className="diary-file-name">{name ?? "图片"}</span>
      </a>
    );
  }
  return (
    <button className="diary-image" onClick={() => onPreview(mediaUrl(mediaId))} title={name ?? "查看"}>
      <img src={mediaUrl(mediaId)} alt={name ?? ""} onError={() => setFailed(true)} />
    </button>
  );
}

/** 一条日记：谁写的、日期、正文、附件。 */
export function DiaryCard({
  entry,
  isMine,
  onDelete,
  onPreview,
  onToast,
}: {
  entry: DiaryEntry;
  isMine: boolean;
  onDelete: () => void;
  onPreview: (url: string) => void;
  onToast: (text: string) => void;
}) {
  return (
    <article className={"diary-card" + (isMine ? " mine" : "")}>
      <div className="diary-card-head">
        <span className={"diary-author " + (isMine ? "me" : "ai")}>
          {isMine ? "我" : <><WhaleLogo size={12} />大肥鱼</>}
        </span>
        <span className="diary-date-text">{formatDateCN(entry.date)}</span>
        <span className="diary-week">{weekdayCN(entry.date)}</span>
        {entry.mood ? (
          <span className="diary-mood-chip" title="当天心情">
            {moodEmoji(entry.mood)} {entry.mood}
          </span>
        ) : null}
        {isMine && (
          <button className="diary-delete" title="删除这条" onClick={onDelete}>
            <TrashIcon size={13} />
          </button>
        )}
      </div>
      {entry.text && <p className="diary-text">{entry.text}</p>}
      {entry.media.length > 0 && (
        <div className="diary-media">
          {entry.media.map((item) =>
            item.kind === "sticker" ? (
              <div className="diary-sticker" key={item.mediaId}>
                <StickerView mediaId={item.mediaId} />
              </div>
            ) : item.kind === "image" || item.kind === "video" ? (
              <DiaryImage key={item.mediaId} mediaId={item.mediaId} name={item.name} onPreview={onPreview} />
            ) : (
              <a
                className="diary-file"
                key={item.mediaId}
                href={mediaUrl(item.mediaId)}
                target="_blank"
                rel="noreferrer"
                onClick={() => onToast("正在打开 " + (item.name ?? "文件"))}
              >
                <FileIcon size={15} />
                <span className="diary-file-name">{item.name ?? "文件"}</span>
                <span className="diary-file-size">{bytesLabel(item.size)}</span>
              </a>
            ),
          )}
        </div>
      )}
    </article>
  );
}

/** 写日记：文字 + 心情 + 图片 / 表情包 / 文件；日期由日历选中日决定（不能写未来）。 */
export function DiaryComposer({
  date,
  onPosted,
  onToast,
  disabled = false,
}: {
  /** 这篇日记写到哪一天（日历里就是选中的那一天） */
  date: string;
  onPosted: () => void;
  onToast: (text: string) => void;
  /** 选中的是未来日期时禁用：不能提前写日记 */
  disabled?: boolean;
}) {
  const [text, setText] = useState("");
  /** 当天心情，可空；只记心情不写字也行 */
  const [mood, setMood] = useState("");
  const [media, setMedia] = useState<DiaryMedia[]>([]);
  const [busy, setBusy] = useState(false);
  const [stickerOpen, setStickerOpen] = useState(false);
  const [stickers, setStickers] = useState<{ id: string; name: string; mediaId: string }[]>([]);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const imageRef = useRef<HTMLInputElement | null>(null);

  const locked = disabled || busy;

  const uploadFiles = async (files: FileList | null, kind: "image" | "file") => {
    if (!files || files.length === 0) return;
    setBusy(true);
    try {
      for (const file of Array.from(files)) {
        const uploaded = await api.upload(
          new Uint8Array(await file.arrayBuffer()),
          file.name,
          file.type || "application/octet-stream",
        );
        setMedia((current) => [
          ...current,
          { mediaId: uploaded.id, kind, name: file.name, size: uploaded.size },
        ]);
      }
    } catch (error) {
      onToast("上传失败：" + (error instanceof Error ? error.message : String(error)));
    } finally {
      setBusy(false);
    }
  };

  const openStickers = async () => {
    if (locked) return;
    setStickerOpen((value) => !value);
    if (stickers.length === 0) {
      try {
        setStickers(await api.stickers());
      } catch {
        onToast("表情包加载失败");
      }
    }
  };

  const post = async () => {
    if (locked || (!text.trim() && media.length === 0 && !mood)) return;
    setBusy(true);
    try {
      await api.addDiary({ text: text.trim(), media, author: "pc", date: date || todayStr(), mood });
      setText("");
      setMood("");
      setMedia([]);
      setStickerOpen(false);
      onPosted();
    } catch (error) {
      onToast("写日记失败：" + (error instanceof Error ? error.message : String(error)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={"diary-composer" + (disabled ? " disabled" : "")}>
      <div className="diary-composer-top">
        <span className="diary-date-pick" title="这篇日记会写到日历里选中的那一天">
          <span>写到</span>
          <span className="diary-date-fixed">{formatDateCN(date)}</span>
          <span className="diary-date-week">{weekdayCN(date)}</span>
        </span>
        <div className="diary-moods" role="group" aria-label="今天的心情">
          {MOODS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={"diary-mood" + (mood === item.id ? " on" : "")}
              title={"今天是" + item.id}
              disabled={locked}
              onClick={() => setMood((current) => (current === item.id ? "" : item.id))}
            >
              <span className="diary-mood-face">{item.emoji}</span>
              {item.id}
            </button>
          ))}
        </div>
      </div>
      <textarea
        value={text}
        disabled={locked}
        onChange={(event) => setText(event.target.value)}
        placeholder={
          disabled
            ? "还没到这一天，先不能写日记；可以提前看看安排。"
            : "今天心情怎么样？做了什么？随手记一句也行，会写到选中的那一天；只选个心情也可以。"
        }
        rows={3}
      />
      {media.length > 0 && (
        <div className="diary-drafts">
          {media.map((item) => (
            <span className="diary-draft" key={item.mediaId}>
              {item.kind === "image" ? <ImageIcon size={12} /> : <FileIcon size={12} />}
              <span>{item.name ?? "附件"}</span>
              <button disabled={busy} onClick={() => setMedia((current) => current.filter((one) => one.mediaId !== item.mediaId))}>
                <CloseIcon size={11} />
              </button>
            </span>
          ))}
        </div>
      )}
      {stickerOpen && !disabled && (
        <div className="diary-sticker-panel">
          {stickers.length === 0 && <span className="diary-hint">还没有表情包</span>}
          {stickers.map((item) => (
            <button
              className="diary-sticker-pick"
              key={item.id}
              title={item.name}
              onClick={() => {
                setMedia((current) => [...current, { mediaId: item.mediaId, kind: "sticker", name: item.name }]);
                setStickerOpen(false);
              }}
            >
              <StickerView mediaId={item.mediaId} />
            </button>
          ))}
        </div>
      )}
      <div className="diary-composer-foot">
        <button className="icon-btn" title="加图片" disabled={locked} onClick={() => imageRef.current?.click()}>
          <ImageIcon size={16} />
        </button>
        <button className="icon-btn" title="加表情包" disabled={locked} onClick={() => void openStickers()}>
          <SmileIcon size={16} />
        </button>
        <button className="icon-btn" title="加文件" disabled={locked} onClick={() => fileRef.current?.click()}>
          <PaperclipIcon size={16} />
        </button>
        <input
          ref={imageRef}
          type="file"
          accept="image/*"
          multiple
          style={{ display: "none" }}
          onChange={(event) => {
            void uploadFiles(event.target.files, "image");
            event.target.value = "";
          }}
        />
        <input
          ref={fileRef}
          type="file"
          multiple
          style={{ display: "none" }}
          onChange={(event) => {
            void uploadFiles(event.target.files, "file");
            event.target.value = "";
          }}
        />
        <span className="diary-composer-hint">
          {formatDateCN(date)} · {weekdayCN(date)}
          {mood ? " · 今天" + mood : ""} · 写给自己也给她看
        </span>
        <button
          className="btn primary"
          disabled={locked || (!text.trim() && media.length === 0 && !mood)}
          onClick={() => void post()}
        >
          {busy ? "保存中…" : "写进日记"}
        </button>
      </div>
    </div>
  );
}
