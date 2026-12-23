const cameraRequests = new WeakMap();
const imageEdgeLimit = 2800;
const fontFamily = '"PingFang TC", "Microsoft JhengHei", system-ui, sans-serif';

export async function openCamera(video) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error("此瀏覽器無法顯示相機預覽，請用系統相機拍照。");
  }

  closeCamera(video);
  const request = {};
  cameraRequests.set(video, request);

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1920 },
        height: { ideal: 1440 }
      }
    });
    if (cameraRequests.get(video) !== request) {
      stopStream(stream);
      throw new Error("相機已關閉。");
    }

    video.muted = true;
    video.playsInline = true;
    video.setAttribute("playsinline", "");
    video.srcObject = stream;
    await video.play();
    if (cameraRequests.get(video) !== request) {
      throw new Error("相機已關閉。");
    }
    return stream;
  } catch (error) {
    if (cameraRequests.get(video) === request) closeCamera(video);
    if (error.name === "NotAllowedError" || error.name === "SecurityError") {
      throw new Error("請允許 Safari 使用相機，或用系統相機拍照。");
    }
    if (error.name === "NotFoundError" || error.name === "NotReadableError" ||
        error.name === "OverconstrainedError") {
      throw new Error("目前無法開啟相機，請用系統相機拍照。");
    }
    throw error;
  }
}

export function closeCamera(video) {
  cameraRequests.delete(video);
  stopStream(video.srcObject);
  video.pause();
  video.srcObject = null;
}

function stopStream(stream) {
  if (stream && typeof stream.getTracks === "function") {
    stream.getTracks().forEach(function (track) { track.stop(); });
  }
}

export async function captureFrame(video) {
  if (!video.videoWidth || !video.videoHeight || video.readyState < 2) {
    throw new Error("相機還在啟動，畫面出現後再拍照。");
  }
  const { canvas, ctx } = makePhotoCanvas(video.videoWidth, video.videoHeight);
  try {
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    return await encodeJpeg(canvas);
  } finally {
    releaseCanvas(canvas);
  }
}

export function startRecording(video) {
  const stream = video.srcObject;
  if (typeof MediaRecorder === "undefined") {
    throw new Error("此瀏覽器無法在網頁內錄影。");
  }
  if (!stream || !stream.getVideoTracks().some(function (track) { return track.readyState === "live"; })) {
    throw new Error("請先啟用相機再開始錄影。");
  }

  const types = ["video/mp4", "video/webm;codecs=vp8", "video/webm"];
  const mimeType = types.find(function (type) {
    return typeof MediaRecorder.isTypeSupported === "function" && MediaRecorder.isTypeSupported(type);
  });
  let recorder;
  try {
    recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  } catch {
    throw new Error("目前無法啟動錄影。");
  }

  const chunks = [];
  const finished = new Promise(function (resolve, reject) {
    recorder.ondataavailable = function (event) {
      if (event.data && event.data.size) chunks.push(event.data);
    };
    recorder.onerror = function () { reject(new Error("錄影中斷，無法儲存影片。")); };
    recorder.onstop = function () {
      if (!chunks.length) {
        reject(new Error("錄影時間太短，沒有可儲存的影片。"));
        return;
      }
      resolve(new Blob(chunks, { type: recorder.mimeType || chunks[0].type || mimeType || "video/mp4" }));
    };
  });
  // The stream can end while the page is hidden, before the user presses stop.
  finished.catch(function () {});

  const startedAt = new Date();
  try {
    recorder.start(1000);
  } catch {
    throw new Error("目前無法啟動錄影。");
  }

  return {
    startedAt,
    finished,
    stop() {
      if (recorder.state !== "inactive") recorder.stop();
      return finished;
    }
  };
}

export function getLocation() {
  return new Promise(function (resolve, reject) {
    if (!navigator.geolocation) {
      reject(new Error("此瀏覽器無法取得定位。"));
      return;
    }
    navigator.geolocation.getCurrentPosition(function (position) {
      const { latitude, longitude, accuracy } = position.coords;
      resolve({ latitude, longitude, accuracy });
    }, function (error) {
      if (error.code === 1) reject(new Error("未取得定位權限。"));
      else if (error.code === 3) reject(new Error("定位逾時，可稍後重試。"));
      else reject(new Error("目前無法取得定位。"));
    }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 12000 });
  });
}

export function cleanPhoto(blob) {
  return withPhotoCanvas(blob, function () {});
}

export async function renderPhoto(original, options) {
  if (options.mode === "original") {
    return options.removeLocation ? cleanPhoto(original) : original;
  }
  return withPhotoCanvas(original, async function (ctx, canvas) {
    const date = options.dateLabel || timestamp(options.createdAt);
    if (options.mode === "time") drawTimeStamp(ctx, canvas, date);
    if (options.mode === "board") await drawBoard(ctx, canvas, options, date);
  });
}

async function withPhotoCanvas(blob, draw) {
  if (!blob || !blob.size) {
    throw new Error("這張照片沒有可讀取的影像。");
  }

  // An HTML image uses the browser's EXIF orientation instead of createImageBitmap,
  // which loses it for Blob inputs in some Safari 15 releases.
  const url = URL.createObjectURL(blob);
  let canvas;
  try {
    const image = await loadImage(url);
    const photo = makePhotoCanvas(image.naturalWidth, image.naturalHeight);
    canvas = photo.canvas;
    const ctx = photo.ctx;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    await draw(ctx, canvas);
    return await encodeJpeg(canvas);
  } finally {
    URL.revokeObjectURL(url);
    if (canvas) releaseCanvas(canvas);
  }
}

function loadImage(url) {
  return new Promise(function (resolve, reject) {
    const image = new Image();
    image.onload = function () { resolve(image); };
    image.onerror = function () {
      reject(new Error("此照片格式無法讀取。請改用相機拍攝，或選擇 JPEG 照片。"));
    };
    image.src = url;
  });
}

function makePhotoCanvas(width, height) {
  if (!width || !height) throw new Error("無法讀取照片尺寸。");
  const scale = Math.min(1, imageEdgeLimit / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) {
    releaseCanvas(canvas);
    throw new Error("暫時無法處理照片，請關閉其他分頁後再試。");
  }
  return { canvas, ctx };
}

function encodeJpeg(canvas) {
  return new Promise(function (resolve, reject) {
    canvas.toBlob(function (jpeg) {
      if (jpeg && jpeg.size) resolve(jpeg);
      else reject(new Error("無法輸出照片，請重新拍攝。"));
    }, "image/jpeg", 0.93);
  });
}

function releaseCanvas(canvas) {
  canvas.width = 1;
  canvas.height = 1;
}

function timestamp(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  function pad(n) { return String(n).padStart(2, "0"); }
  return String(date.getFullYear()) + "/" + pad(date.getMonth() + 1) + "/" +
    pad(date.getDate()) + " " + pad(date.getHours()) + ":" +
    pad(date.getMinutes()) + ":" + pad(date.getSeconds());
}

function numberOr(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function roundedRect(ctx, x, y, width, height, radius) {
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + width, y, x + width, y + height, radius);
  ctx.arcTo(x + width, y + height, x, y + height, radius);
  ctx.arcTo(x, y + height, x, y, radius);
  ctx.arcTo(x, y, x + width, y, radius);
  ctx.closePath();
}

function measureLines(ctx, value, maxWidth, maxLines) {
  const lines = [];
  let current = "";
  for (const character of Array.from(String(value).replace(/\r\n?/g, "\n"))) {
    if (character !== "\n" && ctx.measureText(current + character).width <= maxWidth) {
      current += character;
      continue;
    }
    if (lines.length + 1 === maxLines) {
      while (current && ctx.measureText(current + "…").width > maxWidth) {
        current = Array.from(current).slice(0, -1).join("");
      }
      lines.push(current.trimEnd() + "…");
      return lines;
    }
    lines.push(current.trimEnd());
    current = character === "\n" ? "" : character;
  }
  if (current || !lines.length) lines.push(current.trimEnd());
  return lines;
}

function drawTimeStamp(ctx, canvas, value) {
  const edge = Math.min(canvas.width, canvas.height);
  const margin = Math.round(edge * 0.025);
  const fontSize = Math.max(8, Math.round(edge * 0.042));
  ctx.font = "600 " + fontSize + "px " + fontFamily;
  ctx.textBaseline = "middle";
  const width = Math.min(canvas.width - 2 * margin, ctx.measureText(value).width + fontSize);
  const height = fontSize * 1.75;
  const x = canvas.width - width - margin;
  const y = canvas.height - height - margin;
  roundedRect(ctx, x, y, width, height, Math.min(fontSize * 0.25, width * 0.2));
  ctx.fillStyle = "rgba(12, 25, 21, .88)";
  ctx.fill();
  ctx.fillStyle = "#fffdf5";
  ctx.fillText(value, x + fontSize * 0.5, y + height * 0.5, Math.max(1, width - fontSize));
}

export function boardFieldLabel(label) {
  return label === "工程部位" ? "工程名稱" : label;
}

async function drawBoard(ctx, canvas, options, date) {
  const board = options.board || {};
  const ink = "#18342a";
  const paper = "#f7f8ee";
  const baseWidth = 420;
  const pad = 18;
  const labelWidth = 98;
  const valueWidth = baseWidth - pad * 2 - labelWidth;
  const headerHeight = 54;
  const fields = [{ label: "拍攝時間", value: date }].concat(board.fields || []);
  if (board.showLocation !== false && !options.removeLocation) {
    fields.push({ label: "座標", value: coordinateLabel(options.location) });
  }

  const rows = fields.map(function (field) {
    ctx.font = "600 15px " + fontFamily;
    const label = field.id ? field.label : boardFieldLabel(field.label);
    const labelLines = measureLines(ctx, label, labelWidth - 10, Infinity);
    ctx.font = "400 17px " + fontFamily;
    const lines = measureLines(ctx, String(field.value || "").trim() || "—", valueWidth, 3);
    return {
      labelLines,
      lines,
      height: Math.max(labelLines.length, lines.length) * 22 + 7,
    };
  });
  const signatures = (board.signatures || []).slice(0, 4);
  const signatureImages = await Promise.all(signatures.map(function (signature) {
    return typeof signature.dataURL === "string" && signature.dataURL.startsWith("data:image/png;")
      ? loadImage(signature.dataURL).catch(function () { return null; })
      : null;
  }));

  const fieldsHeight = rows.reduce(function (height, row) {
    return height + row.height;
  }, 0);
  const signatureHeight = signatures.length ? 72 : 0;
  const baseHeight = headerHeight + fieldsHeight + signatureHeight + pad * 2;
  const minEdge = Math.min(canvas.width, canvas.height);
  const margin = minEdge * 0.025;
  const desiredWidth = minEdge * 0.78 * clamp(numberOr(board.scale, 1), 0.45, 1.3);
  const scale = Math.min(
    desiredWidth / baseWidth,
    (canvas.width - margin * 2) / baseWidth,
    (canvas.height - margin * 2) / baseHeight
  );
  const width = baseWidth * scale;
  const height = baseHeight * scale;
  const x = clamp(numberOr(board.x, 0.3) * canvas.width - width / 2, margin, canvas.width - margin - width);
  const y = clamp(numberOr(board.y, 0.74) * canvas.height - height / 2, margin, canvas.height - margin - height);

  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  roundedRect(ctx, 0, 0, baseWidth, baseHeight, 12);
  ctx.fillStyle = paper;
  ctx.fill();
  ctx.clip();
  ctx.textBaseline = "top";

  ctx.fillStyle = "#143d30";
  ctx.fillRect(0, 0, baseWidth, headerHeight);
  ctx.fillStyle = "#fffdf5";
  ctx.font = "700 24px " + fontFamily;
  ctx.fillText(board.templateName || "拍攝紀錄", pad, 15, baseWidth - pad * 2);

  let cursor = headerHeight + pad;
  rows.forEach(function (row, rowIndex) {
    if (rowIndex > 0) {
      ctx.fillStyle = "#dce5d9";
      ctx.fillRect(pad, cursor - 3, baseWidth - pad * 2, 1);
    }
    ctx.fillStyle = "#356452";
    ctx.font = "600 15px " + fontFamily;
    row.labelLines.forEach(function (line, index) {
      ctx.fillText(line, pad, cursor + index * 22 + 2, labelWidth - 10);
    });
    ctx.fillStyle = ink;
    ctx.font = "400 17px " + fontFamily;
    row.lines.forEach(function (line, index) {
      ctx.fillText(line, pad + labelWidth, cursor + index * 22);
    });
    cursor += row.height;
  });

  if (signatures.length) {
    drawSignatures(ctx, signatures, signatureImages, cursor + 4, pad, baseWidth, ink);
  }
  ctx.restore();
}

function coordinateLabel(location) {
  if (!location || !Number.isFinite(location.latitude) || !Number.isFinite(location.longitude)) {
    return "未定位";
  }
  return location.latitude.toFixed(6) + "，" + location.longitude.toFixed(6);
}

function drawSignatures(ctx, signatures, images, y, pad, width, ink) {
  const gap = 8;
  const slot = (width - pad * 2 - gap * (signatures.length - 1)) / signatures.length;
  signatures.forEach(function (signature, index) {
    const x = pad + index * (slot + gap);
    roundedRect(ctx, x, y, slot, 66, 5);
    ctx.fillStyle = "#e8eee3";
    ctx.fill();
    ctx.fillStyle = ink;
    ctx.font = "600 13px " + fontFamily;
    ctx.fillText(signature.role || "簽名", x + 8, y + 6, slot - 16);
    const image = images[index];
    if (!image) {
      ctx.fillStyle = "#52675a";
      ctx.font = "400 13px " + fontFamily;
      ctx.fillText("未簽名", x + 8, y + 28, slot - 16);
      return;
    }
    const scale = Math.min((slot - 16) / image.naturalWidth, 40 / image.naturalHeight);
    ctx.drawImage(image, x + 8, y + 22, image.naturalWidth * scale, image.naturalHeight * scale);
  });
}

export function createSignaturePad(canvas) {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("目前無法開啟簽名區。");

  const previousTouchAction = canvas.style.touchAction;
  canvas.style.touchAction = "none";
  const strokeWidth = Math.max(3, canvas.width / 135);
  let pointerId = null;
  let last;
  let bounds;

  function point(event) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: (event.clientX - rect.left) * canvas.width / Math.max(1, rect.width),
      y: (event.clientY - rect.top) * canvas.height / Math.max(1, rect.height)
    };
  }

  function expandBounds(p) {
    const x = clamp(p.x, 0, canvas.width);
    const y = clamp(p.y, 0, canvas.height);
    if (!bounds) {
      bounds = { left: x, right: x, top: y, bottom: y };
      return;
    }
    bounds.left = Math.min(bounds.left, x);
    bounds.right = Math.max(bounds.right, x);
    bounds.top = Math.min(bounds.top, y);
    bounds.bottom = Math.max(bounds.bottom, y);
  }

  function start(event) {
    if (pointerId !== null || (event.pointerType === "mouse" && event.button !== 0)) return;
    event.preventDefault();
    pointerId = event.pointerId;
    if (canvas.setPointerCapture) canvas.setPointerCapture(pointerId);
    last = point(event);
    expandBounds(last);
    ctx.beginPath();
    ctx.fillStyle = "#172820";
    ctx.arc(last.x, last.y, strokeWidth / 2, 0, Math.PI * 2);
    ctx.fill();
  }

  function move(event) {
    if (event.pointerId !== pointerId) return;
    event.preventDefault();
    const next = point(event);
    ctx.beginPath();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = strokeWidth;
    ctx.strokeStyle = "#172820";
    ctx.moveTo(last.x, last.y);
    ctx.lineTo(next.x, next.y);
    ctx.stroke();
    expandBounds(next);
    last = next;
  }

  function end(event) {
    if (event.pointerId !== pointerId) return;
    pointerId = null;
    last = null;
  }

  function clear() {
    if (pointerId !== null && canvas.hasPointerCapture && canvas.hasPointerCapture(pointerId)) {
      canvas.releasePointerCapture(pointerId);
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    bounds = null;
    pointerId = null;
    last = null;
  }

  canvas.addEventListener("pointerdown", start);
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("lostpointercapture", end);

  return {
    clear,
    destroy() {
      clear();
      canvas.removeEventListener("pointerdown", start);
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerup", end);
      canvas.removeEventListener("pointercancel", end);
      canvas.removeEventListener("lostpointercapture", end);
      canvas.style.touchAction = previousTouchAction;
    },
    isEmpty() {
      return !bounds;
    },
    toDataURL() {
      if (!bounds) return null;
      const margin = Math.ceil(strokeWidth * 1.5);
      const left = Math.max(0, Math.floor(bounds.left) - margin);
      const top = Math.max(0, Math.floor(bounds.top) - margin);
      const width = Math.max(1, Math.min(canvas.width, Math.ceil(bounds.right) + margin) - left);
      const height = Math.max(1, Math.min(canvas.height, Math.ceil(bounds.bottom) + margin) - top);
      const copy = document.createElement("canvas");
      copy.width = width;
      copy.height = height;
      const copyContext = copy.getContext("2d");
      if (!copyContext) {
        releaseCanvas(copy);
        throw new Error("暫時無法儲存簽名，請再試一次。");
      }
      try {
        copyContext.drawImage(canvas, left, top, width, height, 0, 0, width, height);
        return copy.toDataURL("image/png");
      } finally {
        releaseCanvas(copy);
      }
    }
  };
}
