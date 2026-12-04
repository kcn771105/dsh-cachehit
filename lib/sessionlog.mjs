/**
 * 会话日志读取：DECOMPRESS ALL ZSTD FRAMES，从中抽 per-request 用量。
 *
 * DSH 把会话写成 session.v4.jsonl.zstd —— 每次追加一帧，一个文件里是 N 个
 * 独立 zstd frame 的拼接。单次 zstdDecompressSync 只解第一帧，所以必须按
 * magic(0x28B52FFD) 切段逐帧解，否则永远只能读到会话头那一条记录。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

export const dshHome = () => process.env.DSH_HOME || join(homedir(), ".dsh");

export function decodeSessionFile(file) {
  const buf = readFileSync(file);
  const offs = [];
  let i = 0;
  while ((i = buf.indexOf(MAGIC, i)) !== -1) {
    offs.push(i);
    i += 4;
  }
  if (!offs.length) {
    // 可能是未压缩的 jsonl
    return buf.toString("utf8");
  }
  const parts = [];
  for (let k = 0; k < offs.length; k++) {
    const end = k + 1 < offs.length ? offs[k + 1] : buf.length;
    try {
      parts.push(zstdDecompressSync(buf.subarray(offs[k], end)).toString("utf8"));
    } catch {
      // 尾帧可能正在写，跳过
    }
  }
  return parts.join("");
}

export function parseRecords(text) {
  const out = [];
  for (const line of String(text).split("\n")) {
    if (!line) continue;
    try {
      const rec = JSON.parse(line);
      if (rec && typeof rec === "object") out.push(rec);
    } catch {}
  }
  return out;
}

/** cwd → 会话目录名（如 F:\deep seek → --F-deep~0020seek--） */
export function encodeWorkspace(cwd) {
  if (!cwd) return null;
  const body = String(cwd).replace(/[:\\/]+/g, (m) => (m === "\\" || m === "/" ? "-" : ""));
  let out = "";
  for (const ch of body) {
    if (/[A-Za-z0-9._-]/.test(ch)) out += ch;
    else out += `~${ch.codePointAt(0).toString(16).padStart(4, "0")}`;
  }
  return `--${out.replace(/-+/g, "-")}--`;
}

export function listSessions(home = dshHome()) {
  const root = join(home, "sessions");
  if (!existsSync(root)) return [];
  const out = [];
  for (const ws of readdirSync(root)) {
    const wsDir = join(root, ws);
    let entries;
    try {
      if (!statSync(wsDir).isDirectory()) continue;
      entries = readdirSync(wsDir);
    } catch {
      continue;
    }
    for (const id of entries) {
      for (const name of ["session.v4.jsonl.zstd", "session.v4.jsonl", "session.jsonl"]) {
        const file = join(wsDir, id, name);
        if (!existsSync(file)) continue;
        try {
          const st = statSync(file);
          out.push({ workspace: ws, id, file, mtime: st.mtimeMs, bytes: st.size });
        } catch {}
      }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

export function resolveSessionFile({ id, workspace, file } = {}, home = dshHome()) {
  if (file) return file;
  const all = listSessions(home);
  if (!all.length) return null;
  if (id) {
    const hit = all.find((s) => s.id === id);
    if (hit) return hit.file;
  }
  if (workspace) {
    const encoded = encodeWorkspace(workspace);
    const hit = all.find((s) => s.workspace === encoded) || all.find((s) => s.workspace.includes(String(workspace)));
    if (hit) return hit.file;
  }
  return all[0].file;
}

/**
 * 从会话记录里抽 (token 用量 + 当时的 provider/model/effort)。
 * config 取自 request/header 与 model/selection 事件，按 seq 顺序沿用。
 */
export function extractSamples(records) {
  const samples = [];
  let cfg = null;
  for (const rec of records) {
    const type = rec?.type;
    if (type === "request/header") {
      const c = rec.data?.header?.config;
      if (c) cfg = { provider: c.provider, model: c.model, effort: c.reasoningEffort };
    } else if (type === "model/selection") {
      const d = rec.data ?? {};
      const pick = d.selection ?? d.model ?? d;
      cfg = {
        provider: pick?.provider ?? cfg?.provider,
        model: pick?.model ?? pick?.name ?? cfg?.model,
        effort: pick?.reasoningEffort ?? pick?.effort ?? cfg?.effort,
      };
    } else if (type === "assistant/message") {
      const u = rec.data?.usage;
      if (!u) continue;
      const src = rec.data?.source;
      samples.push({
        seq: rec.seq ?? samples.length,
        time: rec.time ?? 0,
        input: Number(u.inputTokens ?? 0),
        cacheRead: Number(u.cacheReadTokens ?? 0),
        output: Number(u.outputTokens ?? 0),
        provider: src?.provider ?? cfg?.provider ?? "?",
        model: src?.model ?? cfg?.model ?? "?",
        effort: cfg?.effort ?? "?",
      });
    }
  }
  return samples;
}

export function readSession(file) {
  const records = parseRecords(decodeSessionFile(file));
  return { file, records, samples: extractSamples(records) };
}
