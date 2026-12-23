import { store } from "./storage.js?v=2";
import { makeZip } from "./zip.js";
import { cleanPhoto, renderPhoto } from "./imaging.js?v=4";

export function captureClock(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  const pad = number => String(number).padStart(2, "0");
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  return { createdAt: date.toISOString(), day, time, dateLabel: `${day.replace(/-/g, "/")} ${time}` };
}

function fileName(value) {
  const clean = String(value).replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/^[. ]+|[. ]+$/g, "");
  return Array.from(clean).slice(0, 36).join("") || "未命名專案";
}

const extensions = {
  "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp",
  "image/heic": "heic", "image/heif": "heif", "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm",
};

export function extensionFor(blob, kind, sourceName = "") {
  const mime = blob.type.split(";")[0].toLowerCase();
  const fallback = sourceName.match(/\.(jpg|jpeg|png|gif|webp|heic|heif|mov|mp4|webm)$/i);
  return extensions[mime] || (fallback ? fallback[1].toLowerCase() : (kind === "video" ? "mp4" : "jpg"));
}

function csvText(value) {
  const original = String(value == null ? "" : value);
  const text = /^[\s]*[=+@-]/.test(original) ? `'${original}` : original;
  return `"${text.replace(/"/g, '""')}"`;
}

export async function prepareArchive(project, day, summaries, options, progress) {
  const selected = summaries.filter(record => record.projectId === project.id && record.day === day && (options.withVideo || record.kind !== "video"));
  if (!selected.length) throw new Error("這一天沒有符合匯出選項的紀錄。");
  const records = [...selected].reverse();
  const entries = [];
  const rows = [["專案", "拍攝時間", "類型", "原圖或影片", "浮水印版", ...(options.removeLocation ? [] : ["緯度", "經度"])].map(csvText).join(",")];

  for (const [index, summary] of records.entries()) {
    progress(index + 1, records.length);
    const record = await store.getRecord(summary.id);
    if (!record || !record.original) throw new Error("其中一筆紀錄無法讀取。請重新開啟相簿後再試。");
    const video = record.kind === "video";
    const tag = `${String(index + 1).padStart(3, "0")}-${record.time.replace(/:/g, "")}`;
    const original = options.removeLocation && !video ? await cleanPhoto(record.original) : record.original;
    const originalName = `${tag}-${video ? "影片" : "原圖"}.${extensionFor(original, record.kind, record.sourceName)}`;
    entries.push({ name: originalName, data: original, date: record.dateLabel ? new Date(`${record.day}T${record.time}`) : record.createdAt });

    let stampedName = "";
    if (record.stamped) {
      const stamp = options.removeLocation && record.mode === "board" ? await renderPhoto(record.original, {
        mode: "board", createdAt: record.createdAt,
        dateLabel: record.dateLabel, board: record.board, location: null, removeLocation: true,
      }) : record.stamped;
      stampedName = `${tag}-${record.mode === "board" ? "白板版" : "時間版"}.jpg`;
      entries.push({ name: stampedName, data: stamp, date: record.createdAt });
    }

    const row = [record.projectName || project.name, record.dateLabel, video ? "影片" : "照片", originalName, stampedName].map(csvText);
    if (!options.removeLocation) row.push(record.location ? record.location.latitude.toFixed(6) : "", record.location ? record.location.longitude.toFixed(6) : "");
    rows.push(row.join(","));
  }

  entries.push({ name: "拍攝清單.csv", data: `\uFEFF${rows.join("\r\n")}\r\n` });
  const blob = await makeZip(entries);
  const filename = `Geohao-${day}-${fileName(project.name)}${options.removeLocation ? "-移除座標" : ""}.zip`;
  const file = new File([blob], filename, { type: "application/zip" });
  return { blob, file, filename };
}
