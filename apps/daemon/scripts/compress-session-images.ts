/**
 * compress-session-images —— 存量会话库大图压缩迁移（图片显示工具批配套）。
 *
 * 背景（2026-11-16 GPT 会话历史加载卡住事故）：旧版前端上传的 user 图片
 * 未压缩（实测 2.4MB PNG dataURL 3032×1584）。wire 端已补 images 预算
 * 盲区（SnapshotMapper capImagesBytes——96KB 上限，超限省略标记保底不卡），
 * 但省略后旧图不可见。本脚本把库里 >阈值 的 images 压到可下发规格，
 * 历史图重新可看（聊天窗 + 模型 seed 同受益——上下文 token 同步变小）。
 *
 * 用法（⚠️ 先停 daemon——SQLite 单写面并发风险）：
 *   bun apps/daemon/scripts/compress-session-images.ts --dry-run   # 预览
 *   bun apps/daemon/scripts/compress-session-images.ts             # 实跑（自动备份）
 *
 * 幂等：已 ≤ 阈值的图跳过；重复跑零改动。备份：helix.db.bak-<ts>（同目录）。
 */
import { Database } from "bun:sqlite";
import { copyFileSync, statSync } from "node:fs";
import sharp from "sharp";

const DB_PATH = process.env.HELIX_DB ?? `${process.env.HOME}/.helix/helix.db`;
/** 压缩阈值：超过才处理（与 wire 端 MAX_SINGLE_IMAGE_BYTES 96KB 拉开梯度——
 * 库内留质量余量，wire 端 96KB 内直通零损失）。 */
const THRESHOLD_BYTES = 512 * 1024;
/** 目标长边（聊天窗显示宽度 ≤1 屏；模型 seed 同规格——TR-315 的 1536 之下
 * 再收紧到 1024：历史重放是回看不是工作面）。 */
const MAX_EDGE = 1024;
const JPEG_QUALITY = 80;

interface EntryLike {
  id?: string;
  role?: string;
  kind?: string;
  images?: string[];
}

async function compressDataUrl(url: string): Promise<string | null> {
  const m = /^data:(image\/(?:png|jpeg|webp|bmp));base64,(.+)$/s.exec(url);
  if (m === null) return null; // 非静态图（GIF 动图等）不动
  const [, mime, b64] = m as unknown as [string, string, string];
  const bytes = Buffer.from(b64, "base64");
  if (bytes.byteLength <= THRESHOLD_BYTES) return null;
  try {
    const img = sharp(bytes, { animated: false });
    const meta = await img.metadata();
    const hasAlpha = meta.hasAlpha === true;
    // 长边超限才缩；转码策略：无 alpha → JPEG q80（UI 截图主形态）；带 alpha → webp q80
    const pipeline =
      meta.width !== undefined && meta.height !== undefined && Math.max(meta.width, meta.height) > MAX_EDGE
        ? img.resize({ width: meta.width >= meta.height ? MAX_EDGE : undefined, height: meta.height > meta.width ? MAX_EDGE : undefined })
        : img;
    const out = hasAlpha ? await pipeline.webp({ quality: JPEG_QUALITY }).toBuffer() : await pipeline.jpeg({ quality: JPEG_QUALITY }).toBuffer();
    if (out.byteLength >= bytes.byteLength) return null; // 压不动（已在低位）不动
    const outMime = hasAlpha ? "image/webp" : "image/jpeg";
    return `data:${outMime};base64,${out.toString("base64")}`;
  } catch {
    return null; // best-effort：解码失败原样保留
  }
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const db = new Database(DBRY_RO(dryRun), { readonly: dryRun });
  const rows = db
    .query<{ session_id: string; entries: string }, []>("select session_id, entries from session_state")
    .all();
  console.log(`扫描 ${rows.length} 个会话（阈值 ${THRESHOLD_BYTES / 1024}KB → 目标 ${MAX_EDGE}px q${JPEG_QUALITY}）`);
  let sessionsTouched = 0;
  let imagesCompressed = 0;
  let bytesBefore = 0;
  let bytesAfter = 0;
  for (const row of rows) {
    let entries: EntryLike[];
    try {
      entries = JSON.parse(row.entries) as EntryLike[];
    } catch {
      continue; // 损坏行不动
    }
    let changed = false;
    for (const entry of entries) {
      if (!Array.isArray(entry.images) || entry.images.length === 0) continue;
      const next: string[] = [];
      let entryChanged = false;
      for (const url of entry.images) {
        if (typeof url !== "string") {
          next.push(url);
          continue;
        }
        const compressed = await compressDataUrl(url);
        if (compressed !== null) {
          entryChanged = true;
          imagesCompressed++;
          bytesBefore += Buffer.byteLength(url, "utf8");
          bytesAfter += Buffer.byteLength(compressed, "utf8");
          next.push(compressed);
        } else {
          next.push(url);
        }
      }
      if (entryChanged) {
        entry.images = next;
        changed = true;
      }
    }
    if (changed) {
      sessionsTouched++;
      const json = JSON.stringify(entries);
      if (!dryRun) {
        db.query("update session_state set entries = ? where session_id = ?").run(json, row.session_id);
      }
      console.log(
        `${dryRun ? "[dry] " : ""}会话 ${row.session_id} 压缩 ${json.length > row.entries.length ? "(!)" : ""}${changed ? "" : ""}`,
      );
    }
  }
  db.close();
  console.log(
    `完成：${sessionsTouched} 会话 / ${imagesCompressed} 图` +
      (imagesCompressed > 0 ? `，${(bytesBefore / 1024 / 1024).toFixed(1)}MB → ${(bytesAfter / 1024 / 1024).toFixed(1)}MB` : ""),
  );
}

/** dry-run 只读打开；实跑前备份。 */
function DBRY_RO(dryRun: boolean): string {
  if (dryRun) return DB_PATH;
  const bak = `${DB_PATH}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  copyFileSync(DB_PATH, bak);
  // WAL/SHM 一并保留快照（备份时 daemon 应已停——wal 为空或已 checkpoint）
  console.log(`备份：${bak}（${(statSync(bak).size / 1024 / 1024).toFixed(0)}MB）`);
  return DB_PATH;
}

await main();
