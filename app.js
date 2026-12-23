import { store, projectTemplateFields } from "./storage.js?v=3";
import { boardFieldLabel, openCamera, closeCamera, captureFrame, getLocation, renderPhoto, createSignaturePad, startRecording } from "./imaging.js?v=4";
import { captureClock, extensionFor, prepareArchive } from "./archive.js?v=6";

const byId = id => document.getElementById(id);
const camera = byId("camera-video");
const fileInput = byId("camera-file");
const sheet = byId("sheet");
const sheetBody = byId("sheet-body");
const sheetActions = byId("sheet-actions");
const contractorLabel = "承攬廠商";
const legacyTemplateFields = {};
const templates = [
  ["work", "施工紀錄", ["工程名稱", "施工項目", "說明"], []],
  ["visit", "現場會勘", ["會勘地點", "會勘事項", "現場情形"], []],
  ["sample", "抽驗紀錄", ["抽驗項目", "批號／編號", "結果"], []],
  ["court", "法院鑑定", ["案件編號", "鑑定地點", "現況"], []],
  ["vendor", "廠商自主查驗", ["查驗部位", "查驗項目", "查驗結果"], ["廠商查驗人員"]],
  ["inspection", "監造會同查驗", ["查驗部位", "查驗項目", "查驗結果"], ["廠商代表", "監造代表"]],
];

const state = {
  projects: [], project: null, board: makeBoard(templates[0]), album: [], albumDay: "", tab: "camera",
  photoMode: "board", captureMode: "photo", location: null, locationAt: 0, locationEnabled: false, locating: false, ready: false,
  preview: false, cameraBusy: false, saving: false, recording: null, pendingPhoto: null, albumVersion: 0,
};
let toastTimer;
let sheetFocus;
let sheetCleanup;
let sheetLocked = false;
let signaturePad;
let locationWatch;
const albumURLs = new Set();

function defaultFields(template) {
  return [
    ...template[2].map((label, index) => ({ id: `${template[0]}:${index}`, label })),
    { id: "contractor", label: contractorLabel },
  ];
}

function templateFields(template, project) {
  return projectTemplateFields(project)[template[0]] ?? defaultFields(template);
}

function fieldsForBoard(template, previousFields = [], project) {
  const defaults = defaultFields(template);
  const values = new Map();
  for (const field of previousFields) {
    const id = field.id ?? defaults.find(entry => entry.label === boardFieldLabel(field.label))?.id;
    if (id) values.set(id, field.value);
  }
  return templateFields(template, project).map(field => ({ ...field, value: values.get(field.id) ?? "" }));
}

function makeBoard(template, old = {}, project) {
  const [templateId, templateName, , roles] = template;
  const contractor = old.fields?.find(entry => entry.id === "contractor" || (!entry.id && entry.label === contractorLabel));
  const fields = fieldsForBoard(template, contractor ? [contractor] : [], project);
  return {
    templateId, templateName, fields,
    signatures: roles.map(role => ({ role, dataURL: null })),
    showLocation: old.showLocation !== false, x: old.x ?? 0.30, y: old.y ?? 0.74, scale: old.scale ?? 1,
  };
}

function clone(value) { return JSON.parse(JSON.stringify(value)); }

function boardForProject(project) {
  const draft = project?.board ? clone(project.board) : makeBoard(templates[0], {}, project);
  const template = templates.find(item => item[0] === draft.templateId);
  if (template) draft.fields = fieldsForBoard(template, draft.fields, project);
  return draft;
}

function uid() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, "0")).join("");
}

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function button(text, handler, kind = "secondary") {
  const element = node("button", text, `button button-${kind}`);
  element.type = "button";
  element.addEventListener("click", handler);
  return element;
}

function option(value, text) {
  const element = node("option", text);
  element.value = value;
  return element;
}

function field(label, control) {
  const group = node("label", null, "field");
  group.append(node("span", label), control);
  return group;
}

function message(text, isError = false) {
  const toast = byId("toast");
  toast.textContent = text;
  toast.classList.toggle("error", isError);
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, isError ? 6500 : 3800);
}

function report(error) { message(error && error.message ? error.message : "操作未完成，請再試一次。", true); }
function attempt(callback) { return async event => { try { await callback(event); } catch (error) { report(error); } }; }

function showSheet(title, content, actions = [], cleanup) {
  if (sheet.hidden) sheetFocus = document.activeElement;
  if (sheetCleanup) sheetCleanup();
  sheetCleanup = cleanup;
  byId("sheet-title").textContent = title;
  sheetBody.replaceChildren(...content);
  updateSheetActions(actions);
  sheet.hidden = false;
  document.body.classList.add("sheet-open");
  sheetBody.scrollTop = 0;
  sheet.querySelector("[role=dialog]").focus();
}

function updateSheetActions(actions) {
  sheetActions.replaceChildren(...actions);
  sheetActions.hidden = !actions.length;
}

function closeSheet() {
  if (sheetLocked || sheet.hidden) return;
  if (sheetCleanup) sheetCleanup();
  sheetCleanup = null;
  sheet.hidden = true;
  sheetBody.replaceChildren();
  sheetActions.replaceChildren();
  document.body.classList.remove("sheet-open");
  if (sheetFocus && sheetFocus.isConnected) sheetFocus.focus();
  sheetFocus = null;
}

function lockSheet(locked) {
  sheetLocked = locked;
  byId("sheet-close").disabled = locked;
}

function updateHeader() {
  byId("project-name").textContent = state.project ? state.project.name : "選擇專案";
  byId("project-caption").textContent = state.project ? state.project.name : "建立或選擇專案後開始拍攝";
  byId("album-caption").textContent = state.project ? state.project.name : "依拍攝日期整理紀錄";
}

function updateControls() {
  const busy = !state.ready || state.saving || state.cameraBusy;
  const video = state.captureMode === "video";
  byId("shutter").disabled = busy;
  byId("shutter").setAttribute("aria-label", state.recording ? "停止錄影" : video ? "錄影" : "拍照");
  byId("shutter").classList.toggle("is-video", video);
  byId("shutter").classList.toggle("is-recording", Boolean(state.recording));
  byId("recording-status").hidden = !state.recording;
  for (const element of document.querySelectorAll("[data-capture-mode]")) {
    element.setAttribute("aria-pressed", String(element.dataset.captureMode === state.captureMode));
    element.disabled = busy || Boolean(state.recording);
  }
  byId("project-switch").disabled = busy || Boolean(state.recording);
  byId("photo-mode").disabled = busy || video;
  byId("mode-description").textContent = video ? "瀏覽器錄影為無聲，起始位置會記在拍攝清單。" : ({
    board: "白板版與原圖同屬一筆紀錄。",
    time: "原圖保留，另存一張只顯示日期與時間的照片。",
    original: "儲存一張照片。",
  })[state.photoMode];
  byId("edit-board").disabled = busy || video;
  byId("board-scale").disabled = busy || video;
  byId("preview-button").disabled = busy;
  byId("camera-empty").hidden = state.preview;
  camera.hidden = !state.preview;
  byId("viewfinder").classList.toggle("has-preview", state.preview);
  byId("camera-empty-title").textContent = state.cameraBusy ? "正在開啟相機" : video ? "準備錄影" : "準備拍攝";
  byId("location-button").disabled = state.locating;
  byId("location-button").textContent = state.locating ? "定位中…" : "定位";
}

function updateBoard() {
  const board = state.board;
  const showBoard = state.captureMode === "photo" && state.photoMode === "board";
  const preview = byId("board-preview");
  preview.hidden = !showBoard;
  byId("time-preview").hidden = state.captureMode !== "photo" || state.photoMode !== "time";
  byId("board-settings").hidden = !showBoard;
  byId("active-template").textContent = board.templateName;
  byId("board-scale").value = board.scale;
  const count = board.signatures.filter(signature => signature.dataURL).length;
  const signatureHint = byId("signature-hint");
  signatureHint.hidden = !board.signatures.length;
  signatureHint.textContent = `簽名 ${count}／${board.signatures.length}`;
  const title = node("div", board.templateName, "board-preview-heading");
  const details = board.fields.map(entry => {
    const row = node("div", null, "board-preview-row");
    row.append(node("span", entry.label), node("strong", entry.value || "—"));
    return row;
  });
  if (board.showLocation) {
    const row = node("div", null, "board-preview-row");
    row.append(node("span", "定位"), node("strong", state.location ? `${state.location.latitude.toFixed(5)}, ${state.location.longitude.toFixed(5)}` : "未定位"));
    details.push(row);
  }
  if (count) details.push(node("div", `已簽名 ${count} 人`, "board-preview-row"));
  preview.replaceChildren(title, ...details);
  positionBoard();
}

function previewGeometry(preview, viewfinder) {
  const box = viewfinder.getBoundingClientRect();
  if (!box.width || !box.height || !preview.offsetWidth || !preview.offsetHeight) {
    return { box, scale: state.board.scale, halfX: 0, halfY: 0 };
  }
  const scale = Math.min(state.board.scale, box.width * 0.9 / preview.offsetWidth, box.height * 0.9 / preview.offsetHeight);
  return {
    box, scale,
    halfX: preview.offsetWidth * scale / (2 * box.width),
    halfY: preview.offsetHeight * scale / (2 * box.height),
  };
}

function constrainBoardCoordinate(value, half) {
  return Math.min(1 - half, Math.max(half, value));
}

function positionBoard() {
  const preview = byId("board-preview");
  const { scale, halfX, halfY } = previewGeometry(preview, byId("viewfinder"));
  preview.style.setProperty("--board-x", `${constrainBoardCoordinate(state.board.x, halfX) * 100}%`);
  preview.style.setProperty("--board-y", `${constrainBoardCoordinate(state.board.y, halfY) * 100}%`);
  preview.style.setProperty("--board-scale", scale);
}

function setLocation(location) {
  state.location = location;
  state.locationAt = location ? Date.now() : 0;
  const status = byId("gps-status");
  status.textContent = location ? `已定位 · ${Math.max(1, Math.round(location.accuracy))} m` : "未定位";
  status.classList.toggle("is-located", Boolean(location));
  updateBoard();
}

function watchLocation() {
  if (!state.locationEnabled || locationWatch !== undefined || state.tab !== "camera" || document.hidden) return;
  locationWatch = navigator.geolocation.watchPosition(({ coords }) => {
    setLocation({ latitude: coords.latitude, longitude: coords.longitude, accuracy: coords.accuracy });
  }, error => {
    if (error.code === 1) {
      state.locationEnabled = false;
      stopLocationWatch();
      setLocation(null);
    }
  }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 15000 });
}

function stopLocationWatch() {
  if (locationWatch === undefined) return;
  navigator.geolocation.clearWatch(locationWatch);
  locationWatch = undefined;
}

async function locate() {
  if (state.locating) return;
  state.locating = true;
  updateControls();
  try {
    setLocation(await getLocation());
    state.locationEnabled = true;
    watchLocation();
    message("已更新拍攝位置");
  } catch (error) { setLocation(null); report(error); }
  finally { state.locating = false; updateControls(); }
}

async function rememberDraft() {
  if (!state.project) return;
  const draft = clone(state.board);
  for (const signature of draft.signatures) signature.dataURL = null;
  const project = await store.updateDraft(state.project.id, draft);
  if (project) syncProject(project);
}

function syncProject(project) {
  state.projects = state.projects.map(item => item.id === project.id ? project : item);
  if (state.project?.id === project.id) state.project = project;
}

async function selectProject(project) {
  await store.setPreference("activeProject", project.id);
  state.project = project;
  state.board = boardForProject(project);
  state.albumDay = "";
  closeSheet();
  updateHeader();
  updateBoard();
  if (state.tab === "album") await refreshAlbum();
}

function showProjects() {
  if (!state.ready) { message("正在開啟裝置相簿，請稍候。"); return; }
  const form = node("form", null, "project-form");
  const input = node("input");
  input.type = "text";
  input.placeholder = "輸入新的專案名稱";
  input.autocomplete = "off";
  input.maxLength = 80;
  input.required = true;
  const create = node("button", "建立專案", "button button-primary");
  create.type = "submit";
  form.append(field("新增專案", input), create);
  form.addEventListener("submit", attempt(async event => {
    event.preventDefault();
    const name = input.value.trim();
    if (!name) { input.focus(); return; }
    if (state.projects.some(project => project.name === name)) { message("已有同名專案，請改用另一個名稱。", true); return; }
    create.disabled = true;
    try {
      const board = makeBoard(templates[0], state.project ? undefined : state.board);
      const project = { id: uid(), name, updatedAt: new Date().toISOString(), board, templateFields: {} };
      await store.saveProject(project);
      state.projects.unshift(project);
      await selectProject(project);
      message(`已建立「${name}」`);
    } finally { create.disabled = false; }
  }));
  const list = node("div", null, "project-list");
  for (const project of state.projects) {
    const row = node("div", null, "project-list-entry");
    const item = button(project.name, attempt(() => selectProject(project)));
    item.classList.add("project-list-item");
    if (state.project && project.id === state.project.id) item.setAttribute("aria-current", "true");
    const rename = button("編輯名稱", () => showRenameProject(project));
    rename.setAttribute("aria-label", `編輯「${project.name}」名稱`);
    row.append(item, rename);
    list.append(row);
  }
  showSheet("選擇專案", [...(list.childElementCount ? [list] : []), form]);
}

function showRenameProject(project) {
  const form = node("form", null, "form-grid");
  form.id = "rename-project-form";
  const input = node("input");
  input.type = "text";
  input.value = project.name;
  input.autocomplete = "off";
  input.maxLength = 80;
  input.required = true;
  form.append(field("專案名稱", input));
  const cancel = button("取消", showProjects);
  const save = node("button", "儲存名稱", "button button-primary");
  save.type = "submit";
  save.setAttribute("form", form.id);
  form.addEventListener("submit", attempt(async event => {
    event.preventDefault();
    const name = input.value.trim();
    if (!name) { message("請輸入專案名稱。", true); input.focus(); return; }
    lockSheet(true);
    input.disabled = cancel.disabled = save.disabled = true;
    try {
      const updated = await store.renameProject(project.id, name);
      if (!updated) throw new Error("找不到要更名的專案。");
      syncProject(updated);
      updateHeader();
    } finally {
      input.disabled = cancel.disabled = save.disabled = false;
      lockSheet(false);
    }
    message(`專案名稱已更新為「${name}」`);
    showProjects();
  }));
  showSheet("編輯專案名稱", [form], [cancel, save]);
  input.focus();
  input.select();
}

function showBoardEditor(draft = clone(state.board)) {
  if (!state.project) { showProjects(); return; }
  const gallery = node("div", null, "form-grid");
  const picker = node("select");
  for (const item of templates) picker.append(option(item[0], item[1]));
  picker.value = draft.templateId;
  picker.addEventListener("change", () => showBoardEditor(makeBoard(templates.find(item => item[0] === picker.value), draft, state.project)));
  gallery.append(field("白板範本", picker), button("自訂範本欄位", () => showTemplateEditor(draft)));
  for (const entry of draft.fields) {
    const input = node("input");
    input.type = "text";
    input.maxLength = 110;
    input.value = entry.value;
    input.addEventListener("input", () => { entry.value = input.value; });
    gallery.append(field(entry.label, input));
  }
  const gps = node("input");
  gps.type = "checkbox";
  gps.checked = draft.showLocation;
  gps.addEventListener("change", () => { draft.showLocation = gps.checked; });
  const gpsField = field("白板顯示 GPS", gps);
  gpsField.classList.add("toggle-field");
  gallery.append(gpsField);
  for (const signature of draft.signatures) {
    const row = node("div", null, "signature-row");
    row.append(node("span", signature.role), button(signature.dataURL ? "重新簽名" : "簽名", () => showSignature(draft, signature)));
    if (signature.dataURL) {
      const image = node("img");
      image.src = signature.dataURL;
      image.alt = `${signature.role}簽名`;
      row.append(image);
    }
    gallery.append(row);
  }
  showSheet("編輯白板", [gallery], [button("套用白板", attempt(async () => {
    state.board = draft;
    await rememberDraft();
    updateBoard();
    closeSheet();
  }), "primary")]);
}

function showTemplateEditor(draft) {
  const template = templates.find(item => item[0] === draft.templateId);
  const project = state.project;
  if (!template || !project) return;
  let columns = templateFields(template, project).map(field => ({ ...field }));
  const rows = node("div", null, "form-grid");

  function renderRows() {
    rows.replaceChildren();
    columns.forEach((column, index) => {
      const row = node("div", null, "template-field-row");
      const input = node("input");
      input.type = "text";
      input.value = column.label;
      input.maxLength = 60;
      input.placeholder = "輸入欄位名稱";
      input.setAttribute("aria-label", `欄位名稱 ${index + 1}`);
      input.addEventListener("input", () => { column.label = input.value; });
      const remove = button("刪除", () => {
        columns = columns.filter(entry => entry.id !== column.id);
        renderRows();
        (rows.children[index]?.querySelector("input") ?? add).focus();
      }, "danger");
      remove.setAttribute("aria-label", `刪除欄位 ${index + 1}`);
      row.append(input, remove);
      rows.append(row);
    });
    if (!columns.length) rows.append(node("p", "目前沒有欄位，可新增欄位。", "quiet"));
  }

  const controls = node("fieldset", null, "template-field-controls");
  const add = button("新增欄位", () => {
    columns.push({ id: uid(), label: "" });
    renderRows();
    rows.lastElementChild.querySelector("input").focus();
  });
  const reset = button("恢復預設欄位", () => {
    columns = defaultFields(template);
    renderRows();
  });
  controls.append(rows, add, reset);
  const legacy = legacyTemplateFields[template[0]];
  if (Array.isArray(legacy) && JSON.stringify(legacy) !== JSON.stringify(columns)) {
    controls.append(button("帶入舊版共用欄位", () => {
      columns = legacy.map(field => ({ ...field }));
      renderRows();
    }));
  }
  const cancel = button("取消", () => showBoardEditor(draft));
  const save = button("儲存範本", attempt(async () => {
    const fields = columns.map(({ id, label }) => ({ id, label: label.trim() }));
    if (fields.some(field => !field.label)) {
      message("請輸入每個欄位的名稱。", true);
      return;
    }
    if (new Set(fields.map(field => field.label)).size !== fields.length) {
      message("欄位名稱不可重複。", true);
      return;
    }
    lockSheet(true);
    controls.disabled = cancel.disabled = save.disabled = true;
    try {
      const updatedProject = await store.updateProjectTemplate(project.id, template[0], fields);
      if (!updatedProject) throw new Error("找不到要儲存範本的專案。");
      syncProject(updatedProject);
      if (state.project?.id === project.id && state.board.templateId === template[0]) {
        state.board.fields = fieldsForBoard(template, state.board.fields, updatedProject);
        updateBoard();
      }
      draft.fields = fieldsForBoard(template, draft.fields, updatedProject);
    } finally {
      controls.disabled = cancel.disabled = save.disabled = false;
      lockSheet(false);
    }
    message("已儲存自訂範本");
    showBoardEditor(draft);
  }), "primary");
  renderRows();
  const hint = node("p", `「${project.name}」專案的「${template[1]}」範本將使用儲存後的欄位。`, "quiet");
  showSheet("自訂範本欄位", [hint, controls], [cancel, save]);
}

function showSignature(draft, signature) {
  const canvas = node("canvas", null, "signature-pad");
  canvas.width = 840;
  canvas.height = 320;
  canvas.setAttribute("aria-label", `${signature.role}簽名區`);
  const reset = button("清除", () => signaturePad.clear());
  const save = button("使用簽名", () => {
    if (signaturePad.isEmpty()) { message("請先在簽名區簽名。", true); return; }
    signature.dataURL = signaturePad.toDataURL();
    showBoardEditor(draft);
  }, "primary");
  showSheet(signature.role, [node("p", "在下方簽名後，點「使用簽名」。", "quiet"), canvas], [button("返回白板", () => showBoardEditor(draft)), reset, save], () => {
    if (signaturePad) signaturePad.destroy();
    signaturePad = null;
  });
  signaturePad = createSignaturePad(canvas);
}

async function enablePreview() {
  if (state.preview) return true;
  if (state.cameraBusy) return false;
  state.cameraBusy = true;
  updateControls();
  try {
    await openCamera(camera);
    if (state.tab !== "camera" || document.hidden) { closeCamera(camera); return false; }
    state.preview = true;
    return true;
  } catch (error) {
    if (state.tab !== "camera" || document.hidden || error.message === "相機已關閉。") return false;
    throw error;
  } finally { state.cameraBusy = false; updateControls(); }
}

function stopPreview() {
  if (state.recording || (!state.preview && !state.cameraBusy)) return;
  closeCamera(camera);
  state.preview = false;
  updateControls();
}

function captureContext(clock = captureClock()) {
  return {
    ...clock, project: state.project,
    location: state.location && Date.now() - state.locationAt < 120000 ? { ...state.location } : null,
    mode: state.photoMode, board: clone(state.board),
  };
}

async function saveCapture(context, original, kind) {
  if (!context.project || !original || !original.size) throw new Error("拍攝未完成，請再試一次。");
  const { project, location, board, createdAt, day, time, dateLabel } = context;
  const mode = kind === "photo" ? context.mode : "original";
  let stamped = null;
  if (mode !== "original") {
    stamped = await renderPhoto(original, { mode, createdAt, dateLabel, location, board });
  }
  await store.saveRecord({
    id: uid(), projectId: project.id, projectName: project.name, location, board, original, stamped,
    kind, mode, createdAt, day, time, dateLabel, sourceName: original.name || "",
  });
  if (kind === "photo" && mode === "board" && state.project && state.project.id === project.id) {
    for (const signature of state.board.signatures) signature.dataURL = null;
    updateBoard();
  }
  if (state.tab === "album") await refreshAlbum();
  message(stamped ? "原圖與浮水印版已儲存" : kind === "video" ? "影片已儲存" : "照片已儲存");
}

async function withSaving(work) {
  state.saving = true;
  updateControls();
  try { await work(); }
  finally { state.saving = false; updateControls(); }
}

async function shutter() {
  if (!state.ready || state.saving || state.cameraBusy) return;
  if (!state.project) { showProjects(); return; }
  if (state.captureMode === "video") {
    if (state.recording) { await state.recording.stop(); return; }
    if (!state.preview && !await enablePreview()) return;
    const recording = startRecording(camera);
    const context = captureContext(captureClock(recording.startedAt));
    state.recording = recording;
    updateControls();
    recording.finished.then(async blob => {
      state.recording = null;
      await withSaving(() => saveCapture(context, blob, "video"));
    }).catch(error => {
      state.recording = null;
      updateControls();
      report(error);
    });
    return;
  }
  const context = captureContext();
  if (state.preview && camera.videoWidth) {
    await withSaving(async () => saveCapture(context, await captureFrame(camera), "photo"));
  } else {
    state.pendingPhoto = context;
    fileInput.value = "";
    fileInput.click();
  }
}

function clearAlbumURLs() {
  for (const url of albumURLs) URL.revokeObjectURL(url);
  albumURLs.clear();
}

async function refreshAlbum() {
  const version = ++state.albumVersion;
  clearAlbumURLs();
  byId("media-grid").replaceChildren();
  const project = state.project;
  const records = project ? await store.listRecords(project.id) : [];
  if (version !== state.albumVersion || state.tab !== "album") return;
  state.album = records;
  const selector = byId("album-date");
  const days = Array.from(new Set(records.map(record => record.day)));
  if (!days.includes(state.albumDay)) state.albumDay = days[0] || "";
  selector.replaceChildren(...days.map(day => option(day, `${day.replace(/-/g, "/")}（${records.filter(record => record.day === day).length} 筆）`)));
  selector.value = state.albumDay;
  byId("album-toolbar").hidden = !records.length;
  const empty = byId("album-empty");
  empty.hidden = Boolean(records.length);
  if (!records.length) {
    empty.replaceChildren(node("h2", project ? "這個專案還沒有紀錄" : "尚未選擇專案"),
      project ? button("返回拍攝", () => chooseTab("camera")) : button("選擇專案", showProjects));
  }
  let visible = 16;
  const daily = records.filter(record => record.day === state.albumDay);
  const renderRange = (from, to) => {
    for (const record of daily.slice(from, to)) {
      const item = node("button", null, "record-card");
      item.type = "button";
      item.addEventListener("click", attempt(() => showRecord(record.id)));
      const media = node("div", record.kind === "video" ? "播放影片" : "照片", "record-media");
      const meta = node("div", null, "record-meta");
      meta.append(node("strong", record.time), node("span", record.kind === "video" ? "影片" : record.hasStamped ? "原圖＋浮水印" : "原圖"));
      item.append(media, meta);
      byId("media-grid").append(item);
      if (record.kind !== "video") attachThumbnail(record, media, version);
    }
  };
  renderRange(0, visible);
  if (daily.length > visible) {
    const more = button("顯示更多", () => {
      more.remove();
      const previous = visible;
      visible += 16;
      renderRange(previous, visible);
      if (daily.length > visible) byId("media-grid").append(more);
    });
    byId("media-grid").append(more);
  }
}

function attachThumbnail(record, media, version) {
  const load = async () => {
    try {
      const stored = await store.getRecord(record.id);
      if (!stored || state.albumVersion !== version || !media.isConnected) return;
      const url = URL.createObjectURL(stored.stamped || stored.original);
      albumURLs.add(url);
      const image = node("img");
      image.alt = "";
      image.loading = "lazy";
      image.addEventListener("error", () => { if (media.isConnected) media.textContent = "照片"; });
      image.src = url;
      media.replaceChildren(image);
    } catch { media.textContent = "照片"; }
  };
  if (typeof IntersectionObserver === "undefined") { load(); return; }
  const observer = new IntersectionObserver(entries => {
    if (!entries.some(entry => entry.isIntersecting)) return;
    observer.disconnect();
    load();
  }, { rootMargin: "80px" });
  observer.observe(media);
}

async function showRecord(id) {
  const record = await store.getRecord(id);
  if (!record) throw new Error("找不到這筆紀錄。");
  const video = record.kind === "video";
  let selected = record.stamped || record.original;
  let mediaURL;
  const media = node(video ? "video" : "img", null, "record-detail");
  if (video) { media.controls = true; media.playsInline = true; }
  else { media.alt = "拍攝紀錄"; }
  function show(blob) {
    if (mediaURL) URL.revokeObjectURL(mediaURL);
    selected = blob;
    mediaURL = URL.createObjectURL(blob);
    media.src = mediaURL;
  }
  const download = button(video ? "下載影片" : "下載這張照片", () => downloadFile(selected, `Geohao-${record.day}-${record.time.replace(/:/g, "")}.${extensionFor(selected, record.kind, record.sourceName)}`));
  const description = node("p", record.dateLabel, "quiet");
  const versions = node("div", null, "mode-switch detail-versions");
  if (record.stamped) {
    const original = button("原圖", () => toggle(record.original));
    const stamped = button(record.mode === "board" ? "白板版" : "時間版", () => toggle(record.stamped));
    function toggle(blob) {
      show(blob);
      original.setAttribute("aria-pressed", String(blob === record.original));
      stamped.setAttribute("aria-pressed", String(blob === record.stamped));
    }
    versions.append(original, stamped);
    toggle(record.stamped);
  } else show(selected);
  const actions = [download];
  if (!video) actions.push(button("刪除這筆照片", () => confirmPhotoDeletion(record), "danger"));
  showSheet(video ? "影片紀錄" : "照片紀錄", [description, ...(record.stamped ? [versions] : []), media], actions, () => {
    if (video) media.pause();
    URL.revokeObjectURL(mediaURL);
  });
}

function confirmPhotoDeletion(record) {
  const versions = record.stamped
    ? `原圖和${record.mode === "board" ? "白板版" : "時間版"}`
    : "原圖";
  const cancel = button("取消", attempt(() => showRecord(record.id)));
  const confirm = button("確認刪除", attempt(async () => {
    lockSheet(true);
    cancel.disabled = confirm.disabled = true;
    try {
      await store.deleteRecord(record.id);
    } finally {
      cancel.disabled = confirm.disabled = false;
      lockSheet(false);
    }
    closeSheet();
    await refreshAlbum();
    if (state.tab === "album") {
      const focus = state.album.length ? byId("album-date") : document.querySelector('[data-tab="album"]');
      focus.focus({ preventScroll: true });
    }
    message("已刪除這筆照片");
  }), "danger");
  showSheet("刪除這筆照片？", [
    node("p", record.dateLabel, "quiet"),
    node("p", `Geohao 會從這個專案永久刪除${versions}。`),
  ], [cancel, confirm]);
  cancel.focus();
}

function downloadFile(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = node("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function showExport() {
  const project = state.project;
  const day = state.albumDay;
  if (!project || !day) return;
  const withVideo = node("input");
  withVideo.type = "checkbox";
  withVideo.checked = true;
  const removeLocation = node("input");
  removeLocation.type = "checkbox";
  const includeField = field("包含影片", withVideo);
  const privacyField = field("移除座標", removeLocation);
  includeField.classList.add("toggle-field");
  privacyField.classList.add("toggle-field");
  const form = node("div", null, "form-grid");
  form.append(includeField, privacyField);
  const status = node("p", `${project.name} · ${day.replace(/-/g, "/")}`, "quiet");
  const guide = node("p", null, "quiet");
  guide.hidden = true;
  const pack = button("製作 ZIP", attempt(async () => {
    status.textContent = "正在整理紀錄…";
    guide.hidden = true;
    lockSheet(true);
    pack.disabled = withVideo.disabled = removeLocation.disabled = true;
    try {
      const summaries = await store.listRecords(project.id);
      const archive = await prepareArchive(project, day, summaries, {
        withVideo: withVideo.checked, removeLocation: removeLocation.checked,
      }, (i, amount) => { status.textContent = `正在整理 ${i}／${amount} 筆紀錄…`; });
      status.textContent = `ZIP 已備妥 · ${archive.filename}`;
      const save = button("下載 ZIP", () => {
        downloadFile(archive.blob, archive.filename);
        guide.hidden = false;
        guide.textContent = "若出現預覽，點「分享 → 儲存到檔案」。開啟郵件後，再從「檔案」加入 ZIP 附件。";
      });
      const shareData = { files: [archive.file], title: "Geohao 拍攝紀錄" };
      let canShare = false;
      try { canShare = Boolean(navigator.share && navigator.canShare && navigator.canShare({ files: shareData.files })); } catch {}
      if (canShare) {
        const share = button("用郵件傳送 ZIP", () => {
          try {
            navigator.share(shareData).catch(error => {
              if (error.name === "AbortError") return;
              guide.hidden = false;
              guide.textContent = "分享未完成。請先下載 ZIP，再從 iPhone「檔案」加入郵件附件。";
            });
          } catch {
            guide.hidden = false;
            guide.textContent = "請先下載 ZIP，再從 iPhone「檔案」加入郵件附件。";
          }
        }, "primary");
        guide.textContent = "從分享選單選「郵件」或公司的郵件 App，確認 ZIP 附件後寄出。";
        updateSheetActions([save, share]);
      } else {
        save.classList.remove("button-secondary");
        save.classList.add("button-primary");
        guide.textContent = "下載 ZIP 後，在 iPhone 的郵件 App 從「檔案」加入附件。";
        updateSheetActions([save]);
      }
      guide.hidden = false;
    } catch (error) {
      status.textContent = error.message || "ZIP 製作未完成，請再試一次。";
    } finally {
      lockSheet(false);
      pack.disabled = withVideo.disabled = removeLocation.disabled = false;
    }
  }), "primary");
  const reset = () => {
    status.textContent = `${project.name} · ${day.replace(/-/g, "/")}`;
    guide.hidden = true;
    updateSheetActions([pack]);
  };
  withVideo.addEventListener("change", reset);
  removeLocation.addEventListener("change", reset);
  showSheet("匯出當天紀錄", [node("p", "一份 ZIP 內含拍攝檔案與 CSV 拍攝清單。", "quiet"), form, status, guide], [pack]);
}

function showInstall() {
  const steps = node("ol", null, "install-steps");
  for (const text of ["在 iPhone 的 Safari 開啟 Geohao。", "點下方工具列的『分享』，選『加入主畫面』。", "點『加入』，回主畫面用 Geohao 圖示開啟，再建立專案拍攝。"]) steps.append(node("li", text));
  showSheet("在 iPhone 加入主畫面", [steps, node("p", "建議從主畫面圖示固定開啟，以便在同一個儲存環境找回相簿。", "quiet")], [button("完成", closeSheet, "primary")]);
}

function chooseTab(tab) {
  if (tab === state.tab) { if (tab === "album") refreshAlbum().catch(report); return; }
  if (state.recording) { message("請先停止錄影再切換頁面。"); return; }
  if (state.tab === "camera") { stopPreview(); stopLocationWatch(); }
  state.tab = tab;
  if (tab === "camera") watchLocation();
  for (const view of document.querySelectorAll(".view")) view.hidden = view.id !== `view-${tab}`;
  for (const item of document.querySelectorAll("[data-tab]")) {
    if (item.dataset.tab === tab) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  }
  if (tab === "album" && state.ready) refreshAlbum().catch(report);
  else { ++state.albumVersion; clearAlbumURLs(); }
  if (tab === "camera") positionBoard();
  window.scrollTo(0, 0);
}

function bindBoardDrag() {
  const preview = byId("board-preview");
  const viewfinder = byId("viewfinder");
  let drag;

  function start(kind, id, x, y) {
    if (drag || preview.hidden || !state.ready || state.saving) return false;
    const bounds = preview.getBoundingClientRect();
    drag = {
      kind, id, board: state.board, moved: false,
      offsetX: x - (bounds.left + bounds.width / 2),
      offsetY: y - (bounds.top + bounds.height / 2),
    };
    return true;
  }

  function move(x, y) {
    if (drag.board !== state.board || preview.hidden) return;
    const { box, halfX, halfY } = previewGeometry(preview, viewfinder);
    if (!box.width || !box.height) return;
    const board = drag.board;
    board.x = constrainBoardCoordinate((x - box.left - drag.offsetX) / box.width, halfX);
    board.y = constrainBoardCoordinate((y - box.top - drag.offsetY) / box.height, halfY);
    drag.moved = true;
    positionBoard();
  }

  const finish = attempt(async () => {
    const save = drag?.moved && drag.board === state.board;
    drag = null;
    if (save) await rememberDraft();
  });
  const isPointer = event => drag?.kind === "pointer" && drag.id === event.pointerId;
  preview.addEventListener("pointerdown", event => {
    if (event.pointerType === "touch" && "ontouchstart" in window) return;
    if (event.button === 0) start("pointer", event.pointerId, event.clientX, event.clientY);
  });
  window.addEventListener("pointermove", event => {
    if (!isPointer(event)) return;
    if (event.buttons) move(event.clientX, event.clientY);
    else finish();
  });
  for (const eventName of ["pointerup", "pointercancel"]) {
    window.addEventListener(eventName, event => { if (isPointer(event)) finish(); });
  }

  // Track touch directly so Safari does not have to retain pointer capture on the board.
  function changedFinger(event) {
    if (drag?.kind === "touch") return Array.from(event.changedTouches).find(finger => finger.identifier === drag.id);
  }
  preview.addEventListener("touchstart", event => {
    if (event.touches.length !== 1) return;
    const finger = event.changedTouches[0];
    if (start("touch", finger.identifier, finger.clientX, finger.clientY) && event.cancelable) event.preventDefault();
  }, { passive: false });
  window.addEventListener("touchmove", event => {
    const finger = changedFinger(event);
    if (!finger) return;
    if (event.cancelable) event.preventDefault();
    move(finger.clientX, finger.clientY);
  }, { passive: false });
  for (const eventName of ["touchend", "touchcancel"]) {
    window.addEventListener(eventName, event => { if (changedFinger(event)) finish(); });
  }
  window.addEventListener("blur", finish);
}

function bind() {
  byId("project-switch").addEventListener("click", showProjects);
  byId("album-project").addEventListener("click", showProjects);
  byId("edit-board").addEventListener("click", () => showBoardEditor());
  byId("location-button").addEventListener("click", locate);
  byId("preview-button").addEventListener("click", attempt(enablePreview));
  byId("shutter").addEventListener("click", attempt(shutter));
  byId("quick-album").addEventListener("click", () => chooseTab("album"));
  byId("export-open").addEventListener("click", showExport);
  byId("install-help").addEventListener("click", showInstall);
  byId("sheet-close").addEventListener("click", closeSheet);
  sheet.addEventListener("click", event => { if (event.target === sheet) closeSheet(); });
  document.addEventListener("keydown", event => { if (event.key === "Escape") closeSheet(); });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { stopPreview(); stopLocationWatch(); }
    else watchLocation();
  });
  window.addEventListener("resize", positionBoard);
  for (const tab of document.querySelectorAll("[data-tab]")) tab.addEventListener("click", () => chooseTab(tab.dataset.tab));
  for (const tab of document.querySelectorAll("[data-capture-mode]")) tab.addEventListener("click", () => {
    state.captureMode = tab.dataset.captureMode;
    updateControls();
    updateBoard();
  });
  byId("album-date").addEventListener("change", attempt(async event => { state.albumDay = event.target.value; await refreshAlbum(); }));
  byId("photo-mode").addEventListener("change", attempt(async event => {
    state.photoMode = event.target.value;
    updateControls();
    updateBoard();
    await store.setPreference("photoMode", state.photoMode);
  }));
  byId("shutter-side").addEventListener("change", attempt(async event => {
    document.querySelector(".camera-layout").dataset.shutter = event.target.value;
    await store.setPreference("shutterSide", event.target.value);
  }));
  byId("board-scale").addEventListener("input", event => { state.board.scale = Number(event.target.value); positionBoard(); });
  byId("board-scale").addEventListener("change", attempt(rememberDraft));
  fileInput.addEventListener("change", attempt(async () => {
    const original = fileInput.files && fileInput.files[0];
    const context = state.pendingPhoto;
    state.pendingPhoto = null;
    if (!original || !context) return;
    await withSaving(() => saveCapture(context, original, "photo"));
  }));

  bindBoardDrag();
}

function tick() {
  if (!byId("time-preview").hidden) byId("time-preview").textContent = captureClock().dateLabel;
  if (state.location && Date.now() - state.locationAt > 120000) setLocation(null);
}

async function initialize() {
  bind();
  updateControls();
  updateBoard();
  tick();
  setInterval(tick, 1000);
  try {
    const [projects, activeId, photoMode, shutterSide, savedFields] = await Promise.all([
      store.listProjects(), store.getPreference("activeProject"), store.getPreference("photoMode"), store.getPreference("shutterSide"),
      Promise.all(templates.map(template => store.getPreference(`templateFields:${template[0]}`))),
    ]);
    templates.forEach((template, index) => {
      if (Array.isArray(savedFields[index])) legacyTemplateFields[template[0]] = savedFields[index];
    });
    state.projects = projects;
    state.project = projects.find(project => project.id === activeId) || null;
    state.board = boardForProject(state.project);
    if (["board", "time", "original"].includes(photoMode)) state.photoMode = photoMode;
    byId("photo-mode").value = state.photoMode;
    byId("shutter-side").value = shutterSide === "left" ? "left" : "right";
    document.querySelector(".camera-layout").dataset.shutter = byId("shutter-side").value;
    state.ready = true;
    updateHeader();
    updateBoard();
    if (state.tab === "album") await refreshAlbum();
  } catch (error) { report(error); }
  finally { updateControls(); }
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});
}

initialize();
