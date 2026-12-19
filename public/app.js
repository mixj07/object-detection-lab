"use strict";

const $ = id => document.getElementById(id);
const PALETTE = ["#ffb323", "#35dca1", "#6cc5ff", "#e98cff", "#ff8e79"];
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const EVAL_PREFIX = { "m1-knife": "m1", "m2-pencil": "m2", "m3-ruler": "m3" };

let authMode = "signin";
let profile = null;
let models = [];
let modelsMeta = [];
let historyRows = [];
let feedbackRows = [];
let adminProfiles = [];

// Single detect state
let photo = null;
let photoName = "";
let rawBoxes = [];
let shownBoxes = [];
let lastDetectMeta = null;
let detectBusy = false;
let imageTicket = 0;

// Batch state
let batchResults = [];
let batchBusy = false;

// Camera state
let camStream = null;
let camLoopTimer = null;
let camRunning = false;
let camBusy = false;
let camLastFpsTime = 0;
let camLastBoxes = [];

function esc(v) {
  const amp = String.fromCharCode(38);
  return String(v ?? "")
    .replaceAll("&", amp + "amp;")
    .replaceAll("<", amp + "lt;")
    .replaceAll(">", amp + "gt;")
    .replaceAll('"', amp + "quot;")
    .replaceAll("'", amp + "#39;");
}


function colorFor(label) {
  const fixed = { kitchen_knife: 0, pencil: 1, ruler: 2 };
  const n = fixed[label] ?? Array.from(String(label)).reduce((s, c) => s + c.codePointAt(0), 0) % PALETTE.length;
  return PALETTE[n];
}

function avgConfText(boxes) {
  if (!boxes || !boxes.length) return "N/A";
  const sum = boxes.reduce((s, b) => s + (Number.isFinite(b.score) ? b.score : 0), 0);
  const pct = (sum / boxes.length) * 100;
  return Number.isFinite(pct) ? pct.toFixed(1) + "%" : "N/A";
}

function countByClass(boxes) {
  const out = {};
  for (const b of boxes) out[b.label] = (out[b.label] || 0) + 1;
  return out;
}

function fmtDate(iso) {
  if (!iso) return "—";
  try { return new Date(iso).toLocaleString(); } catch { return iso; }
}

function fmtMetric(v) {
  if (v === null || v === undefined || v === "" || Number.isNaN(Number(v))) return "Pending";
  return Number(v).toFixed(4);
}

function modelTitleById(id) {
  return models.find(m => m.id === id)?.title || id;
}

function makeThumbnail(source, maxW = 360) {
  const sz = Detector.sourceSize(source);
  if (!sz.w || !sz.h) return null;
  const scale = Math.min(1, maxW / Math.max(sz.w, sz.h));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(sz.w * scale));
  c.height = Math.max(1, Math.round(sz.h * scale));
  const ctx = c.getContext("2d");
  ctx.drawImage(source, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.65);
}

function drawBoxesOnCanvas(canvas, source, boxes, maxDim = 1600) {
  const { w, h } = Detector.sourceSize(source);
  if (!w || !h) return;
  const ratio = Math.min(1, maxDim / Math.max(w, h));
  canvas.width = Math.max(1, Math.round(w * ratio));
  canvas.height = Math.max(1, Math.round(h * ratio));
  const ctx = canvas.getContext("2d");
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  const sx = canvas.width / w;
  const sy = canvas.height / h;
  const font = Math.max(14, Math.round(Math.max(canvas.width, canvas.height) / 36));
  ctx.font = `bold ${font}px sans-serif`;
  ctx.lineWidth = Math.max(2.5, font / 5);

  for (const box of boxes) {
    const ink = colorFor(box.label);
    const pct = Math.round((Number.isFinite(box.score) ? box.score : 0) * 100) + "%";
    const text = `${box.label} ${pct}`;
    const x = box.left * sx, y = box.top * sy;
    ctx.strokeStyle = ink;
    ctx.strokeRect(x, y, (box.right - box.left) * sx, (box.bottom - box.top) * sy);
    const tw = ctx.measureText(text).width + 10;
    const tx = Math.max(0, Math.min(x, canvas.width - tw));
    const ty = Math.max(0, y - font - 7);
    ctx.fillStyle = ink;
    ctx.fillRect(tx, ty, tw, font + 6);
    ctx.fillStyle = "#132c25";
    ctx.fillText(text, tx + 5, ty + font);
  }
}

function validateImageFile(file) {
  if (!file) return "No file chosen.";
  if (!ALLOWED_TYPES.has(file.type)) {
    const ext = file.name.split(".").pop()?.toLowerCase() || "";
    if (!["jpg", "jpeg", "png", "webp"].includes(ext)) {
      return `Unsupported file "${file.name}". Choose a JPG, PNG, or WebP image.`;
    }
  }
  if (file.size > MAX_FILE_BYTES) {
    return `File "${file.name}" exceeds the 10 MB limit.`;
  }
  return null;
}

// =========================================================================
// AUTH & BOOTSTRAP
// =========================================================================
document.querySelectorAll("[data-auth-tab]").forEach(btn => {
  btn.addEventListener("click", () => {
    authMode = btn.dataset.authTab;
    document.querySelectorAll("[data-auth-tab]").forEach(b => b.classList.toggle("active", b === btn));
    $("name-wrap").hidden = authMode !== "signup";
    $("auth-submit").textContent = authMode === "signup" ? "Create Account" : "Sign In";
    $("auth-password").autocomplete = authMode === "signup" ? "new-password" : "current-password";
    $("auth-msg").textContent = "";
    $("auth-msg").className = "auth-msg";
  });
});

$("auth-form").addEventListener("submit", async e => {
  e.preventDefault();
  const msg = $("auth-msg");
  const email = $("auth-email").value.trim();
  const password = $("auth-password").value;
  const fullName = $("auth-name").value.trim();
  msg.className = "auth-msg";
  msg.textContent = authMode === "signup" ? "Creating account..." : "Signing in...";
  $("auth-submit").disabled = true;
  try {
    if (authMode === "signup") {
      const out = await SB.signUp(email, password, fullName);
      if (out.needsConfirmation) {
        msg.className = "auth-msg ok";
        msg.textContent = "Account created! Check your email to confirm, then sign in.";
        return;
      }
    } else {
      await SB.signIn(email, password);
    }
    await enterApp();
  } catch (err) {
    msg.className = "auth-msg err";
    msg.textContent = err.message;
  } finally {
    $("auth-submit").disabled = false;
  }
});

$("logout-btn").addEventListener("click", async () => {
  stopCamera();
  await SB.signOut();
  try { sessionStorage.removeItem("od_lab_tab"); } catch {}
  profile = null;
  historyRows = [];
  feedbackRows = [];
  $("app-view").hidden = true;
  $("auth-view").hidden = false;
  $("auth-password").value = "";
  $("auth-msg").textContent = "";
});

async function boot() {
  try {
    const { configured, session } = await SB.init();
    $("config-warning").hidden = configured;
    $("auth-submit").disabled = !configured;
    if (configured && session?.access_token) {
      await enterApp();
    }
    } catch (err) {
    $("auth-msg").className = "auth-msg err";
    $("auth-msg").textContent = err.message;
  } finally {
    document.documentElement.classList.remove("restoring-session");
  }
}


async function enterApp() {
  profile = await SB.getMyProfile();
  if (!profile) {
    await SB.signOut();
    throw new Error("No profile record found for this account. Ensure schema.sql trigger ran.");
  }
  if (!profile.is_active) {
    await SB.signOut();
    throw new Error("This account has been deactivated by an administrator.");
  }

  $("auth-view").hidden = true;
  $("app-view").hidden = false;
  $("user-email").textContent = profile.email;
  $("user-role").textContent = profile.role.toUpperCase();
  $("user-role").classList.toggle("admin", profile.role === "admin");
  $("admin-tab-btn").hidden = profile.role !== "admin";

    await initModels();
  await Promise.all([refreshHistory(), refreshModelsMeta(), refreshFeedback()]);
  if (profile.role === "admin") await refreshAdminData();
  renderAnalytics();
  let savedTab = "detect";
  try { savedTab = sessionStorage.getItem("od_lab_tab") || "detect"; } catch {}
  activateTab(savedTab, false);
}

async function initModels() {
  if (!globalThis.ort) {
    $("status").textContent = "Browser runtime missing from /vendor/.";
    return;
  }
  ort.env.wasm.wasmPaths = "/vendor/";
  ort.env.wasm.numThreads = 1;
  const res = await fetch("/api/models");
  if (!res.ok) throw new Error("Could not load /api/models.");
  models = await res.json();

  const fillSelect = (sel, includeAll, blankLabel) => {
    sel.innerHTML = "";
    if (blankLabel) sel.add(new Option(blankLabel, ""));
    if (includeAll && models.length > 1) sel.add(new Option("All listed detectors", "*"));
    for (const m of models) sel.add(new Option(m.title, m.id));
  };
  fillSelect($("detector"), true);
  fillSelect($("batch-model"), true);
  fillSelect($("cam-model"), false);
  fillSelect($("hist-model"), false, "All models");
  $("detector").disabled = !models.length;

  $("samples").innerHTML = "";
  try {
    const sres = await fetch("/samples.json");
    if (sres.ok) {
      for (const s of await sres.json()) {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = s.title;
        b.onclick = () => { $("photo").value = ""; loadPhoto(s.file, s.description || s.title, false); };
        $("samples").append(b);
      }
    }
  } catch { /* optional samples */ }

  $("status").textContent = "Ready. Choose a photo or try a sample.";
  lockDetect();
}

// =========================================================================
// NAVIGATION TABS
// =========================================================================
function activateTab(tab, reload = true) {
  if (tab === "admin" && profile?.role !== "admin") tab = "detect";
  if (!document.querySelector(`.nav-btn[data-tab="${tab}"]`)) tab = "detect";
  try { sessionStorage.setItem("od_lab_tab", tab); } catch {}
  document.querySelectorAll(".nav-btn").forEach(b => b.classList.toggle("active", b.dataset.tab === tab));
  document.querySelectorAll(".tab-panel").forEach(p => {
    const on = p.id === "tab-" + tab;
    p.hidden = !on;
    p.classList.toggle("active", on);
  });
  if (!reload) return;
  if (tab === "history") renderHistory();
  if (tab === "analytics") renderAnalytics();
  if (tab === "models") refreshModelsMeta();
  if (tab === "feedback") { populateFbSelect(); renderFeedback(); }
  if (tab === "admin" && profile?.role === "admin") refreshAdminData();
}

document.querySelectorAll(".nav-btn").forEach(btn => {
  btn.addEventListener("click", () => activateTab(btn.dataset.tab, true));
});


// =========================================================================
// TAB 1: SINGLE IMAGE DETECTION
// =========================================================================
function lockDetect() {
  $("detector").disabled = detectBusy || !models.length;
  $("photo").disabled = detectBusy;
  $("confidence").disabled = detectBusy;
  $("detect").disabled = detectBusy || !models.length || !photo;
  $("clear-detect").disabled = detectBusy || !photo;
  $("samples").querySelectorAll("button").forEach(b => b.disabled = detectBusy);
  const hasRun = Boolean(photo && lastDetectMeta);
  $("export-png").disabled = !hasRun;
  $("export-csv").disabled = !hasRun;
  $("export-pdf").disabled = !hasRun;
  $("open-quick-fb").disabled = !(lastDetectMeta?.savedIds?.length);
}

function renderSingleOverlay() {
  const threshPct = Number($("confidence").value);
  const thresh = threshPct / 100;
  shownBoxes = rawBoxes.filter(b => b.score >= thresh).sort((a, b) => b.score - a.score);

  $("list").replaceChildren();
  $("class-counts-bar").replaceChildren();
  $("count").textContent = shownBoxes.length + (shownBoxes.length === 1 ? " object" : " objects");
  $("kpi-objects").textContent = String(shownBoxes.length);
  $("kpi-avg-conf").textContent = avgConfText(shownBoxes);

  if (photo) {
    drawBoxesOnCanvas($("result"), photo, shownBoxes);
  }

  const counts = countByClass(shownBoxes);
  for (const [cls, n] of Object.entries(counts)) {
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.textContent = `${cls}: ${n}`;
    $("class-counts-bar").append(chip);
  }

  for (const box of shownBoxes) {
    const ink = colorFor(box.label);
    const pct = Math.round(box.score * 100) + "%";
    const li = document.createElement("li");
    const dot = document.createElement("span");
    dot.className = "dot";
    dot.style.backgroundColor = ink;
    li.append(dot, document.createTextNode(box.label));
    if (models.length > 1) {
      const m = document.createElement("span");
      m.className = "model-name";
      m.textContent = box.model;
      li.append(m);
    }
    const sc = document.createElement("strong");
    sc.textContent = pct;
    li.append(sc);
    $("list").append(li);
  }

  if (lastDetectMeta) {
    $("no-obj-thresh").textContent = threshPct + "%";
    $("no-object-banner").hidden = shownBoxes.length > 0;
  } else {
    $("no-object-banner").hidden = true;
  }
}

async function loadPhoto(url, name, revoke = false) {
  const ticket = ++imageTicket;
  photo = null;
  photoName = "";
  rawBoxes = [];
  shownBoxes = [];
  lastDetectMeta = null;
  $("result").hidden = true;
  $("empty").hidden = false;
  $("no-object-banner").hidden = true;
  $("quick-fb-form").hidden = true;
  $("kpi-ms").textContent = "0 ms";
  $("kpi-saved").textContent = "—";
  renderSingleOverlay();
  lockDetect();
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    if (ticket !== imageTicket) return;
    photo = img;
    photoName = name;
    $("file-name").textContent = name;
    $("result").hidden = false;
    $("empty").hidden = true;
    drawBoxesOnCanvas($("result"), photo, []);
    $("status").textContent = "Photo ready. Click Detect objects.";
  } catch {
    if (ticket === imageTicket) {
      $("status").textContent = "Invalid or corrupted image. Use a valid JPG, PNG, or WebP.";
    }
  } finally {
    if (revoke) URL.revokeObjectURL(url);
    lockDetect();
  }
}

$("photo").addEventListener("change", () => {
  const file = $("photo").files[0];
  if (!file) return;
  const err = validateImageFile(file);
  if (err) {
    $("status").textContent = err;
    $("photo").value = "";
    return;
  }
  loadPhoto(URL.createObjectURL(file), file.name, true);
});

const dz = $("dropzone");
["dragenter", "dragover"].forEach(ev => dz.addEventListener(ev, e => {
  e.preventDefault();
  dz.classList.add("drag");
}));
["dragleave", "drop"].forEach(ev => dz.addEventListener(ev, e => {
  e.preventDefault();
  dz.classList.remove("drag");
}));
dz.addEventListener("drop", e => {
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  const err = validateImageFile(file);
  if (err) { $("status").textContent = err; return; }
  loadPhoto(URL.createObjectURL(file), file.name, true);
});

$("confidence").addEventListener("input", () => {
  $("threshold").textContent = $("confidence").value + "%";
  if (lastDetectMeta) renderSingleOverlay();
});

$("detector").addEventListener("change", () => {
  if (photo) {
    rawBoxes = [];
    lastDetectMeta = null;
    $("kpi-ms").textContent = "0 ms";
    $("kpi-saved").textContent = "—";
    renderSingleOverlay();
    $("status").textContent = "Model changed. Click Detect objects.";
    lockDetect();
  }
});

$("clear-detect").addEventListener("click", () => {
  photo = null; photoName = ""; rawBoxes = []; shownBoxes = []; lastDetectMeta = null;
  $("photo").value = "";
  $("file-name").textContent = "No file selected";
  $("result").hidden = true;
  $("empty").hidden = false;
  $("no-object-banner").hidden = true;
  $("quick-fb-form").hidden = true;
  $("kpi-ms").textContent = "0 ms";
  $("kpi-saved").textContent = "—";
  renderSingleOverlay();
  $("status").textContent = "Cleared. Choose a photo or try a sample.";
  lockDetect();
});

$("detect").addEventListener("click", async () => {
  if (detectBusy || !photo) return;
  detectBusy = true;
  lockDetect();
  const threshPct = Number($("confidence").value);
  const thresh = threshPct / 100;
  const selection = $("detector").value === "*" ? models : models.filter(m => m.id === $("detector").value);
  const collected = [];
  const perModel = [];
  let totalMs = 0;

  try {
    for (const m of selection) {
      $("status").textContent = `Running ${m.title}...`;
      const out = await Detector.run(photo, m, Math.min(0.05, thresh));
      totalMs += out.inferenceMs;
      collected.push(...out.boxes);
      const filtered = out.boxes.filter(b => b.score >= thresh);
      perModel.push({ model: m, inferenceMs: out.inferenceMs, boxes: filtered });
    }
    rawBoxes = collected;
    const savedIds = [];
    lastDetectMeta = {
      inferenceMs: Math.round(totalMs * 100) / 100,
      modelLabel: $("detector").value === "*" ? "All 3 models" : selection[0].title,
      thresholdPct: threshPct,
      savedIds
    };
    renderSingleOverlay();
    $("kpi-ms").textContent = lastDetectMeta.inferenceMs + " ms";

    const thumb = makeThumbnail($("result"), 360);
    for (const item of perModel) {
      const saved = await SB.saveDetection({
        user_id: profile.id,
        model_id: item.model.id,
        input_type: "upload",
        filename: photoName || "uploaded_image",
        confidence_threshold: thresh,
        inference_ms: item.inferenceMs,
        total_objects: item.boxes.length,
        class_counts: countByClass(item.boxes),
        boxes: item.boxes.map(b => ({
          label: b.label, score: Math.round(b.score * 10000) / 10000,
          left: Math.round(b.left), top: Math.round(b.top),
          right: Math.round(b.right), bottom: Math.round(b.bottom)
        })),
        annotated_thumbnail: thumb
      });
      savedIds.push(saved.id);
    }
    $("kpi-saved").textContent = "Yes";
    $("status").textContent = shownBoxes.length
      ? `Detection complete (${shownBoxes.length} object${shownBoxes.length === 1 ? "" : "s"}). Saved to history.`
      : `No objects met ${threshPct}% threshold. Empty run logged to history.`;
    await refreshHistory();
    renderAnalytics();
  } catch (err) {
    $("kpi-saved").textContent = "Error";
    $("status").textContent = "Error: " + err.message;
  } finally {
    detectBusy = false;
    lockDetect();
  }
});

// Exports (PNG, CSV, PDF)
$("export-png").addEventListener("click", async () => {
  try {
    await Exports.exportCanvasPng($("result"), (photoName || "detection") + "_annotated");
  } catch (err) { $("status").textContent = err.message; }
});

$("export-csv").addEventListener("click", () => {
  const headers = ["Index", "Model", "Label", "Confidence %", "Left", "Top", "Right", "Bottom"];
  const rows = shownBoxes.map((b, i) => [
    i + 1, b.model, b.label, (b.score * 100).toFixed(1),
    Math.round(b.left), Math.round(b.top), Math.round(b.right), Math.round(b.bottom)
  ]);
  Exports.exportCsv(headers, rows, (photoName || "detection") + "_results");
});

$("export-pdf").addEventListener("click", () => {
  if (!lastDetectMeta) return;
  Exports.exportDetectionPdf({
    canvas: $("result"),
    title: "Object Detection Report",
    modelLabel: lastDetectMeta.modelLabel,
    filename: photoName || "uploaded_image",
    inputType: "upload",
    thresholdPct: Number($("confidence").value),
    inferenceMs: lastDetectMeta.inferenceMs,
    boxes: shownBoxes,
    classCounts: countByClass(shownBoxes),
    avgConfLabel: avgConfText(shownBoxes),
    createdAt: new Date().toLocaleString(),
    outName: (photoName || "detection") + "_report"
  });
});

// Quick feedback from Detect tab
$("open-quick-fb").addEventListener("click", () => {
  $("quick-fb-form").hidden = !$("quick-fb-form").hidden;
});
$("cancel-quick-fb").addEventListener("click", () => { $("quick-fb-form").hidden = true; });
$("quick-fb-form").addEventListener("submit", async e => {
  e.preventDefault();
  const detId = lastDetectMeta?.savedIds?.[0];
  if (!detId) return;
  try {
    await SB.submitFeedback({
      detection_id: detId,
      user_id: profile.id,
      feedback_type: $("qfb-type").value,
      expected_class: $("qfb-expected").value.trim() || null,
      notes: $("qfb-notes").value.trim() || null
    });
    $("qfb-notes").value = "";
    $("qfb-expected").value = "";
    $("quick-fb-form").hidden = true;
    $("status").textContent = "Feedback submitted and saved.";
    await refreshFeedback();
    renderAnalytics();
  } catch (err) {
    $("status").textContent = "Feedback failed: " + err.message;
  }
});

// =========================================================================
// TAB 2: BATCH PROCESSING
// =========================================================================
$("batch-conf").addEventListener("input", () => {
  $("batch-conf-out").textContent = $("batch-conf").value + "%";
});
$("batch-files").addEventListener("change", () => {
  $("batch-run").disabled = !$("batch-files").files.length || batchBusy;
});

$("batch-run").addEventListener("click", async () => {
  const files = Array.from($("batch-files").files || []);
  if (!files.length || batchBusy) return;
  batchBusy = true;
  batchResults = [];
  $("batch-grid").innerHTML = "";
  $("batch-run").disabled = true;
  $("batch-csv").disabled = true;
  $("batch-progress-wrap").hidden = false;

  const thresh = Number($("batch-conf").value) / 100;
  const selection = $("batch-model").value === "*" ? models : models.filter(m => m.id === $("batch-model").value);
  let totalObjs = 0, zeroCount = 0, totalMs = 0, processed = 0;

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    $("batch-status").textContent = `Processing ${i + 1} / ${files.length}: ${file.name}`;
    $("batch-progress-bar").style.width = `${Math.round((i / files.length) * 100)}%`;

    const invalid = validateImageFile(file);
    if (invalid) {
      batchResults.push({ filename: file.name, model: selection.map(m => m.title).join("+"), objects: 0, ms: 0, counts: {}, error: invalid });
      renderBatchCard(batchResults[batchResults.length - 1], null);
      continue;
    }
    const objUrl = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = objUrl;
      await img.decode();
      let boxes = [], ms = 0;
      const tempCanvas = document.createElement("canvas");
      const perModel = [];
      for (const m of selection) {
        const out = await Detector.run(img, m, thresh);
        ms += out.inferenceMs;
        boxes.push(...out.boxes);
        perModel.push({ model: m, ms: out.inferenceMs, boxes: out.boxes });
      }
      drawBoxesOnCanvas(tempCanvas, img, boxes, 640);
      const thumb = makeThumbnail(tempCanvas, 320);

      for (const item of perModel) {
        await SB.saveDetection({
          user_id: profile.id,
          model_id: item.model.id,
          input_type: "batch",
          filename: file.name,
          confidence_threshold: thresh,
          inference_ms: item.ms,
          total_objects: item.boxes.length,
          class_counts: countByClass(item.boxes),
          boxes: item.boxes.map(b => ({
            label: b.label, score: Math.round(b.score * 10000) / 10000,
            left: Math.round(b.left), top: Math.round(b.top),
            right: Math.round(b.right), bottom: Math.round(b.bottom)
          })),
          annotated_thumbnail: thumb
        });
      }
      processed++;
      totalObjs += boxes.length;
      if (!boxes.length) zeroCount++;
      totalMs += ms;
      const rec = {
        filename: file.name,
        model: selection.map(m => m.title).join(", "),
        objects: boxes.length,
        ms: Math.round(ms * 100) / 100,
        counts: countByClass(boxes),
        error: null
      };
      batchResults.push(rec);
      renderBatchCard(rec, thumb);
    } catch (err) {
      batchResults.push({ filename: file.name, model: selection.map(m => m.title).join("+"), objects: 0, ms: 0, counts: {}, error: err.message });
      renderBatchCard(batchResults[batchResults.length - 1], null);
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  }

  $("batch-progress-bar").style.width = "100%";
  $("batch-status").textContent = `Done: ${processed} processed of ${files.length}.`;
  $("batch-total-imgs").textContent = String(processed);
  $("batch-total-objs").textContent = String(totalObjs);
  $("batch-empty").textContent = String(zeroCount);
  $("batch-avg-ms").textContent = processed ? Math.round(totalMs / processed) + " ms" : "0 ms";
  $("batch-run").disabled = false;
  $("batch-csv").disabled = !batchResults.length;
  batchBusy = false;
  await refreshHistory();
  renderAnalytics();
});

function renderBatchCard(rec, thumb) {
  const card = document.createElement("div");
  card.className = "batch-card";
  const imgHtml = thumb ? `<img src="${thumb}" alt="${esc(rec.filename)}">` : "";
  const body = rec.error
    ? `<p style="color:var(--danger)"><strong>Error:</strong> ${esc(rec.error)}</p>`
    : `<p><strong>${rec.objects}</strong> object(s) • ${rec.ms} ms</p><p class="small muted">${esc(Object.entries(rec.counts).map(([k, v]) => `${k}: ${v}`).join(", ") || "None detected")}</p>`;
  card.innerHTML = `${imgHtml}<div class="meta"><strong>${esc(rec.filename)}</strong>${body}</div>`;
  $("batch-grid").append(card);
}

$("batch-csv").addEventListener("click", () => {
  const headers = ["Filename", "Model", "Objects", "Counts", "Inference ms", "Error"];
  const rows = batchResults.map(r => [
    r.filename, r.model, r.objects,
    Object.entries(r.counts).map(([k, v]) => `${k}:${v}`).join("; "),
    r.ms, r.error || ""
  ]);
  Exports.exportCsv(headers, rows, "batch_detection_summary");
});

// =========================================================================
// TAB 3: LIVE CAMERA
// =========================================================================
let camLastSnapCanvas = null;

function showCamSnapshot(snapCanvas, objCount, ms, modelTitle) {
  let box = $("cam-snap-box");
  if (!box) {
    box = document.createElement("div");
    box.id = "cam-snap-box";
    box.style.cssText = "margin-top:12px;padding:12px;border:1px solid var(--line);border-radius:8px;background:#f7faf8;";
    const title = document.createElement("p");
    title.id = "cam-snap-meta";
    title.className = "small";
    title.style.cssText = "font-weight:600;margin:0 0 8px;";
    const img = document.createElement("img");
    img.id = "cam-snap-img";
    img.alt = "Captured camera snapshot";
    img.style.cssText = "max-width:100%;max-height:420px;border-radius:6px;border:1px solid var(--line);display:block;";
    box.append(title, img);
    const listEl = $("cam-list");
    if (listEl && listEl.parentNode) listEl.parentNode.insertBefore(box, listEl);
  }
  const timeStr = new Date().toLocaleTimeString();
  $("cam-snap-meta").textContent = "Last captured snapshot (" + timeStr + ") — " + modelTitle + " • " + objCount + " object(s) • " + ms + " ms";
  $("cam-snap-img").src = snapCanvas.toDataURL("image/jpeg", 0.9);
  box.hidden = false;
}

$("cam-conf").addEventListener("input", () => {
  $("cam-conf-out").textContent = $("cam-conf").value + "%";
});

$("cam-start").addEventListener("click", async () => {
  if (!navigator.mediaDevices?.getUserMedia) {
    $("cam-status").textContent = "Camera API unavailable in this browser (use HTTPS or localhost).";
    return;
  }
  try {
    camStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment", width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false
    });
    const video = $("cam-video");
    video.hidden = false;
    video.style.cssText = "position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none;";
    video.srcObject = camStream;
    await video.play();
    $("cam-placeholder").hidden = true;
    $("cam-start").disabled = true;
    $("cam-stop").disabled = false;
    $("cam-live").disabled = false;
    $("cam-capture").disabled = false;
    $("cam-png").disabled = false;
    $("cam-status").textContent = "Camera active. Click Capture & save or Start live loop.";
    drawCameraPreview();
  } catch (err) {
    $("cam-status").textContent = "Camera access denied or unavailable: " + err.message;
  }
});

function drawCameraPreview() {
  if (!camStream || camRunning) return;
  const video = $("cam-video");
  const canvas = $("cam-canvas");
  if (video.videoWidth > 0) {
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
  }
  if (camStream && !camRunning) requestAnimationFrame(drawCameraPreview);
}

function stopCamera() {
  camRunning = false;
  if (camLoopTimer) { clearTimeout(camLoopTimer); camLoopTimer = null; }
  if (camStream) {
    camStream.getTracks().forEach(t => t.stop());
    camStream = null;
  }
  const video = $("cam-video");
  video.srcObject = null;
  video.hidden = true;
  $("cam-placeholder").hidden = false;
  $("cam-start").disabled = false;
  $("cam-stop").disabled = true;
  $("cam-live").disabled = true;
  $("cam-live").textContent = "Start live loop";
  $("cam-capture").disabled = true;
  $("cam-png").disabled = !camLastSnapCanvas;
  $("cam-status").textContent = "Camera stopped.";
}

$("cam-stop").addEventListener("click", stopCamera);

async function runCameraFrame(saveToDb) {
  if (!camStream || camBusy) return;
  const model = models.find(m => m.id === $("cam-model").value);
  const video = $("cam-video");
  if (!model) return;
  if (!video.videoWidth) {
    $("cam-status").textContent = "Waiting for camera frame... try again in a second.";
    return;
  }
  camBusy = true;
  const thresh = Number($("cam-conf").value) / 100;
  try {
    const out = await Detector.run(video, model, thresh);
    camLastBoxes = out.boxes;
    drawBoxesOnCanvas($("cam-canvas"), video, out.boxes, 960);
    $("cam-objs").textContent = String(out.boxes.length);
    $("cam-ms").textContent = out.inferenceMs + " ms";
    const now = performance.now();
    if (camLastFpsTime) {
      const fps = 1000 / Math.max(1, now - camLastFpsTime);
      $("cam-fps").textContent = fps.toFixed(1);
    }
    camLastFpsTime = now;

    $("cam-list").replaceChildren();
    for (const b of out.boxes) {
      const li = document.createElement("li");
      const dot = document.createElement("span");
      dot.className = "dot";
      dot.style.backgroundColor = colorFor(b.label);
      const sc = document.createElement("strong");
      sc.textContent = Math.round(b.score * 100) + "%";
      li.append(dot, document.createTextNode(b.label), sc);
      $("cam-list").append(li);
    }

    if (saveToDb) {
      const snapCanvas = document.createElement("canvas");
      drawBoxesOnCanvas(snapCanvas, video, out.boxes, 960);
      camLastSnapCanvas = snapCanvas;
      showCamSnapshot(snapCanvas, out.boxes.length, out.inferenceMs, model.title);
      $("cam-png").disabled = false;

      const thumb = makeThumbnail(snapCanvas, 360);
      await SB.saveDetection({
        user_id: profile.id,
        model_id: model.id,
        input_type: "camera",
        filename: "camera_" + new Date().toISOString().slice(11, 19).replace(/:/g, "-") + ".jpg",
        confidence_threshold: thresh,
        inference_ms: out.inferenceMs,
        total_objects: out.boxes.length,
        class_counts: countByClass(out.boxes),
        boxes: out.boxes.map(b => ({
          label: b.label, score: Math.round(b.score * 10000) / 10000,
          left: Math.round(b.left), top: Math.round(b.top),
          right: Math.round(b.right), bottom: Math.round(b.bottom)
        })),
        annotated_thumbnail: thumb
      });
      $("cam-status").textContent = "Snapshot saved (" + out.boxes.length + " object(s), " + out.inferenceMs + " ms). See preview below.";
      await refreshHistory();
      renderAnalytics();
    }
  } catch (err) {
    $("cam-status").textContent = "Camera inference error: " + err.message;
  } finally {
    camBusy = false;
  }
}

$("cam-live").addEventListener("click", () => {
  if (!camStream) return;
  camRunning = !camRunning;
  $("cam-live").textContent = camRunning ? "Pause live loop" : "Start live loop";
  $("cam-status").textContent = camRunning ? "Live detection running (not auto-saving every frame)." : "Live loop paused.";
  if (camRunning) {
    camLastFpsTime = 0;
    const tick = async () => {
      if (!camRunning || !camStream) return;
      await runCameraFrame(false);
      if (camRunning) camLoopTimer = setTimeout(tick, 120);
    };
    tick();
  } else {
    drawCameraPreview();
  }
});

$("cam-capture").addEventListener("click", () => runCameraFrame(true));
$("cam-png").addEventListener("click", () => Exports.exportCanvasPng(camLastSnapCanvas || $("cam-canvas"), "camera_capture"));

// =========================================================================
// TAB 4: HISTORY (SEARCH, FILTER, VIEW, DELETE, CSV)
// =========================================================================
async function refreshHistory() {
  try {
    historyRows = await SB.getDetections(500);
  } catch (err) {
    $("hist-tbody").innerHTML = `<tr><td colspan="9" style="color:var(--danger)">${esc(err.message)}</td></tr>`;
    return;
  }
  renderHistory();
  populateFbSelect();
}

function getFilteredHistory() {
  const q = $("hist-search").value.trim().toLowerCase();
  const modelF = $("hist-model").value;
  const inputF = $("hist-input").value;
  const emptyF = $("hist-empty").value;
  return historyRows.filter(r => {
    if (modelF && r.model_id !== modelF) return false;
    if (inputF && r.input_type !== inputF) return false;
    if (emptyF === "zero" && r.total_objects > 0) return false;
    if (emptyF === "with" && r.total_objects === 0) return false;
    if (q) {
      const hay = `${r.filename || ""} ${r.model_id} ${JSON.stringify(r.class_counts || {})}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderHistory() {
  const rows = getFilteredHistory();
  const tbody = $("hist-tbody");
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="9" class="center muted">No matching detection records.</td></tr>';
    return;
  }
  tbody.innerHTML = rows.map(r => {
    const thumb = r.annotated_thumbnail
      ? `<img class="thumb" src="${r.annotated_thumbnail}" alt="">`
      : '<span class="muted small">—</span>';
    return `<tr>
      <td>${thumb}</td>
      <td class="small">${esc(fmtDate(r.created_at))}</td>
      <td>${esc(r.filename || "—")}</td>
      <td class="small">${esc(modelTitleById(r.model_id))}</td>
      <td>${esc(r.input_type)}</td>
      <td>${Math.round(Number(r.confidence_threshold || 0) * 100)}%</td>
      <td><strong>${r.total_objects}</strong></td>
      <td class="small">${Number(r.inference_ms || 0).toFixed(1)} ms</td>
      <td style="white-space:nowrap">
        <button type="button" class="ghost sm" data-view-det="${esc(r.id)}">View</button>
        <button type="button" class="danger sm" data-del-det="${esc(r.id)}">Delete</button>
      </td>
    </tr>`;
  }).join("");

  tbody.querySelectorAll("[data-view-det]").forEach(btn => {
    btn.onclick = () => openDetailModal(btn.dataset.viewDet);
  });
  tbody.querySelectorAll("[data-del-det]").forEach(btn => {
    btn.onclick = async () => {
      if (!confirm("Delete this detection record permanently?")) return;
      try {
        await SB.deleteDetection(btn.dataset.delDet);
        await refreshHistory();
        renderAnalytics();
      } catch (err) { alert("Delete failed: " + err.message); }
    };
  });
}

["hist-search", "hist-model", "hist-input", "hist-empty"].forEach(id => {
  $(id).addEventListener("input", renderHistory);
  $(id).addEventListener("change", renderHistory);
});
$("hist-refresh").addEventListener("click", async () => { await refreshHistory(); renderAnalytics(); });
$("hist-csv").addEventListener("click", () => {
  const rows = getFilteredHistory();
  Exports.exportCsv(
    ["ID", "Date", "File", "Model", "Input Type", "Threshold %", "Total Objects", "Class Counts", "Inference ms"],
    rows.map(r => [
      r.id, r.created_at, r.filename || "", r.model_id, r.input_type,
      Math.round(Number(r.confidence_threshold || 0) * 100), r.total_objects,
      JSON.stringify(r.class_counts || {}), r.inference_ms
    ]),
    "detection_history"
  );
});

function openDetailModal(id) {
  const r = historyRows.find(x => x.id === id);
  if (!r) return;
  $("modal-title").textContent = r.filename || "Detection Details";
  const boxes = Array.isArray(r.boxes) ? r.boxes : [];
  const boxRows = boxes.length
    ? boxes.map((b, i) => `<li><strong>#${i + 1} ${esc(b.label)}</strong> — ${Math.round((b.score || 0) * 100)}% [${b.left}, ${b.top}, ${b.right}, ${b.bottom}]</li>`).join("")
    : '<li class="muted">No objects detected above threshold.</li>';
  $("modal-body").innerHTML = `
    ${r.annotated_thumbnail ? `<img src="${r.annotated_thumbnail}" alt="">` : ""}
    <p class="small"><strong>Model:</strong> ${esc(modelTitleById(r.model_id))} • <strong>Type:</strong> ${esc(r.input_type)} • <strong>Threshold:</strong> ${Math.round(Number(r.confidence_threshold || 0) * 100)}% • <strong>Time:</strong> ${Number(r.inference_ms || 0).toFixed(1)} ms</p>
    <p class="small"><strong>Date:</strong> ${esc(fmtDate(r.created_at))}</p>
    <h3>Bounding Boxes (${boxes.length})</h3>
    <ul class="det-list">${boxRows}</ul>
  `;
  $("detail-modal").hidden = false;
}
$("modal-close").addEventListener("click", () => { $("detail-modal").hidden = true; });
$("detail-modal").addEventListener("click", e => {
  if (e.target === $("detail-modal")) $("detail-modal").hidden = true;
});

// =========================================================================
// TAB 5: ANALYTICS
// =========================================================================
function renderBars(containerId, entries) {
  const el = $(containerId);
  if (!entries.length) {
    el.innerHTML = '<p class="small muted">No data yet. Run a detection to populate charts.</p>';
    return;
  }
  const max = Math.max(1, ...entries.map(e => e[1]));
  el.innerHTML = entries.map(([label, val]) => {
    const pct = val > 0 ? Math.max(3, (val / max) * 100) : 0;
    return `<div class="bar-row">
      <span class="bar-label" title="${esc(label)}">${esc(label)}</span>
      <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
      <span class="bar-val">${val}</span>
    </div>`;
  }).join("");
}

function renderAnalytics() {
  const totalScans = historyRows.length;
  const totalObjects = historyRows.reduce((s, r) => s + (Number(r.total_objects) || 0), 0);
  const zeroScans = historyRows.filter(r => Number(r.total_objects) === 0).length;
  const zeroRate = totalScans ? ((zeroScans / totalScans) * 100).toFixed(1) + "%" : "0%";
  const avgMs = totalScans
    ? (historyRows.reduce((s, r) => s + (Number(r.inference_ms) || 0), 0) / totalScans).toFixed(1) + " ms"
    : "0 ms";

  $("an-scans").textContent = String(totalScans);
  $("an-objects").textContent = String(totalObjects);
  $("an-zero-rate").textContent = zeroRate;
  $("an-avg-ms").textContent = avgMs;
  $("an-feedback").textContent = String(feedbackRows.length);

  const byModel = {};
  const byClass = {};
  const byInput = {};
  const byDay = {};
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000);
    byDay[d.toISOString().slice(0, 10)] = 0;
  }
  for (const r of historyRows) {
    byModel[modelTitleById(r.model_id)] = (byModel[modelTitleById(r.model_id)] || 0) + 1;
    byInput[r.input_type] = (byInput[r.input_type] || 0) + 1;
    const day = (r.created_at || "").slice(0, 10);
    if (day in byDay) byDay[day]++;
    for (const [k, v] of Object.entries(r.class_counts || {})) {
      byClass[k] = (byClass[k] || 0) + Number(v || 0);
    }
  }
  renderBars("chart-models", Object.entries(byModel));
  renderBars("chart-classes", Object.entries(byClass));
  renderBars("chart-inputs", Object.entries(byInput));
  renderBars("chart-days", Object.entries(byDay).map(([d, n]) => [d.slice(5), n]));
}

// =========================================================================
// TAB 6: MODEL PERFORMANCE DASHBOARD
// =========================================================================
async function refreshModelsMeta() {
  try {
    modelsMeta = await SB.getModelsMetadata();
  } catch (err) {
    $("models-tbody").innerHTML = `<tr><td colspan="9" style="color:var(--danger)">${esc(err.message)}</td></tr>`;
    return;
  }
  $("models-tbody").innerHTML = modelsMeta.map(m => `<tr>
    <td><strong>${esc(m.title)}</strong></td>
    <td><code>${esc(m.class_name)}</code></td>
    <td>${m.train_images} / ${m.val_images} / ${m.test_images}</td>
    <td>${m.total_boxes}</td>
    <td>${fmtMetric(m.precision_val)}</td>
    <td>${fmtMetric(m.recall_val)}</td>
    <td><strong>${fmtMetric(m.f1_val)}</strong></td>
    <td>${fmtMetric(m.map50_val)}</td>
    <td>${fmtMetric(m.map50_95_val)}</td>
  </tr>`).join("");

  $("models-cards").innerHTML = modelsMeta.map(m => {
    const pfx = EVAL_PREFIX[m.id] || m.id;
    return `<div class="panel model-card">
      <h2>${esc(m.title)}</h2>
      <p class="small"><strong>Source:</strong> <a href="${esc(m.dataset_source)}" target="_blank" rel="noopener">${esc(m.dataset_version)}</a> • <strong>License:</strong> ${esc(m.dataset_license)}</p>
      <p class="small"><strong>Total images:</strong> ${m.total_images} (${m.train_images}/${m.val_images}/${m.test_images}) • <strong>Eval split:</strong> ${esc(m.eval_split)}</p>
      <p class="small muted"><strong>Limitations:</strong> ${esc(m.limitations || "None noted.")}</p>
      <div class="img-pair">
        <figure>
          <img src="/eval/${pfx}-cm.png" alt="${esc(m.title)} confusion matrix" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'img-fallback',textContent:'Copy confusion_matrix_normalized.png to site/public/eval/${pfx}-cm.png'}))">
          <figcaption>Confusion Matrix (Normalized)</figcaption>
        </figure>
        <figure>
          <img src="/eval/${pfx}-results.png" alt="${esc(m.title)} training curves" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'img-fallback',textContent:'Copy results.png to site/public/eval/${pfx}-results.png'}))">
          <figcaption>Training Curves (results.png)</figcaption>
        </figure>
      </div>
    </div>`;
  }).join("");
}

// =========================================================================
// TAB 7: FEEDBACK
// =========================================================================
function populateFbSelect() {
  const sel = $("fb-det-select");
  const cur = sel.value;
  sel.innerHTML = "";
  if (!historyRows.length) {
    sel.add(new Option("No saved detections yet", ""));
    return;
  }
  for (const r of historyRows.slice(0, 60)) {
    sel.add(new Option(`${r.filename || "scan"} — ${modelTitleById(r.model_id)} (${r.total_objects} obj)`, r.id));
  }
  if (cur) sel.value = cur;
}

async function refreshFeedback() {
  try {
    feedbackRows = await SB.getFeedback();
  } catch {
    feedbackRows = [];
  }
  renderFeedback();
}

function renderFeedback() {
  const tbody = $("fb-tbody");
  if (!feedbackRows.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="center muted">No feedback submitted yet.</td></tr>';
    return;
  }
  tbody.innerHTML = feedbackRows.map(f => `<tr>
    <td class="small">${esc(fmtDate(f.created_at))}</td>
    <td class="small"><code>${esc(String(f.detection_id).slice(0, 8))}</code></td>
    <td>${esc(f.feedback_type.replace(/_/g, " "))}</td>
    <td>${esc(f.expected_class || "—")}</td>
    <td class="small">${esc(f.notes || "—")}</td>
    <td><span class="badge ${esc(f.status)}">${esc(f.status)}</span></td>
    <td><button type="button" class="danger sm" data-del-fb="${esc(f.id)}">Delete</button></td>
  </tr>`).join("");
  tbody.querySelectorAll("[data-del-fb]").forEach(btn => {
    btn.onclick = async () => {
      try {
        await SB.deleteFeedback(btn.dataset.delFb);
        await refreshFeedback();
        renderAnalytics();
      } catch (err) { alert(err.message); }
    };
  });
}

$("fb-form").addEventListener("submit", async e => {
  e.preventDefault();
  const detId = $("fb-det-select").value;
  if (!detId) { $("fb-msg").textContent = "Run a detection first."; return; }
  try {
    await SB.submitFeedback({
      detection_id: detId,
      user_id: profile.id,
      feedback_type: $("fb-type").value,
      expected_class: $("fb-expected").value.trim() || null,
      notes: $("fb-notes").value.trim() || null
    });
    $("fb-expected").value = "";
    $("fb-notes").value = "";
    $("fb-msg").textContent = "Report saved.";
    await refreshFeedback();
    if (profile.role === "admin") await refreshAdminData();
    renderAnalytics();
  } catch (err) {
    $("fb-msg").textContent = "Error: " + err.message;
  }
});

// =========================================================================
// TAB 8: ADMIN PANEL
// =========================================================================
async function refreshAdminData() {
  if (profile?.role !== "admin") return;
  try {
    adminProfiles = await SB.getAllProfiles();
  } catch (err) {
    $("admin-users-tbody").innerHTML = `<tr><td colspan="6" style="color:var(--danger)">${esc(err.message)}</td></tr>`;
    return;
  }
  $("admin-users-tbody").innerHTML = adminProfiles.map(u => {
    const isSelf = u.id === profile.id;
    return `<tr>
      <td>${esc(u.email)}</td>
      <td>${esc(u.full_name || "—")}</td>
      <td><span class="badge ${u.role === "admin" ? "admin" : ""}">${esc(u.role)}</span></td>
      <td><span class="badge ${u.is_active ? "" : "inactive"}">${u.is_active ? "ACTIVE" : "DISABLED"}</span></td>
      <td class="small">${esc(fmtDate(u.created_at))}</td>
      <td style="white-space:nowrap">
        <button type="button" class="ghost sm" data-toggle-role="${esc(u.id)}" data-cur-role="${esc(u.role)}" ${isSelf ? "disabled" : ""}>Make ${u.role === "admin" ? "user" : "admin"}</button>
        <button type="button" class="ghost sm" data-toggle-active="${esc(u.id)}" data-cur-active="${u.is_active}" ${isSelf ? "disabled" : ""}>${u.is_active ? "Disable" : "Enable"}</button>
      </td>
    </tr>`;
  }).join("");

  $("admin-users-tbody").querySelectorAll("[data-toggle-role]").forEach(btn => {
    btn.onclick = async () => {
      const next = btn.dataset.curRole === "admin" ? "user" : "admin";
      try { await SB.updateProfile(btn.dataset.toggleRole, { role: next }); await refreshAdminData(); }
      catch (err) { alert(err.message); }
    };
  });
  $("admin-users-tbody").querySelectorAll("[data-toggle-active]").forEach(btn => {
    btn.onclick = async () => {
      const next = btn.dataset.curActive !== "true";
      try { await SB.updateProfile(btn.dataset.toggleActive, { is_active: next }); await refreshAdminData(); }
      catch (err) { alert(err.message); }
    };
  });

  $("admin-fb-tbody").innerHTML = feedbackRows.length
    ? feedbackRows.map(f => `<tr>
        <td class="small">${esc(fmtDate(f.created_at))}</td>
        <td class="small"><code>${esc(String(f.user_id).slice(0, 8))}</code></td>
        <td>${esc(f.feedback_type.replace(/_/g, " "))}</td>
        <td>${esc(f.expected_class || "—")}</td>
        <td class="small">${esc(f.notes || "—")}</td>
        <td>
          <select data-fb-status="${esc(f.id)}">
            <option value="open" ${f.status === "open" ? "selected" : ""}>open</option>
            <option value="reviewed" ${f.status === "reviewed" ? "selected" : ""}>reviewed</option>
            <option value="resolved" ${f.status === "resolved" ? "selected" : ""}>resolved</option>
          </select>
        </td>
        <td><button type="button" class="danger sm" data-adm-del-fb="${esc(f.id)}">Delete</button></td>
      </tr>`).join("")
    : '<tr><td colspan="7" class="center muted">No feedback reports yet.</td></tr>';

  $("admin-fb-tbody").querySelectorAll("[data-fb-status]").forEach(sel => {
    sel.onchange = async () => {
      try { await SB.updateFeedback(sel.dataset.fbStatus, { status: sel.value }); await refreshFeedback(); }
      catch (err) { alert(err.message); }
    };
  });
  $("admin-fb-tbody").querySelectorAll("[data-adm-del-fb]").forEach(btn => {
    btn.onclick = async () => {
      try { await SB.deleteFeedback(btn.dataset.admDelFb); await refreshFeedback(); await refreshAdminData(); }
      catch (err) { alert(err.message); }
    };
  });

  $("admin-models-editor").innerHTML = modelsMeta.map(m => `<div class="admin-model-box">
    <h3>${esc(m.title)} (<code>${esc(m.id)}</code>)</h3>
    <label>Limitations note</label>
    <textarea rows="2" id="adm-lim-${esc(m.id)}">${esc(m.limitations || "")}</textarea>
    <div class="btn-row"><button type="button" class="primary sm" data-save-model="${esc(m.id)}">Save note</button></div>
  </div>`).join("");

  $("admin-models-editor").querySelectorAll("[data-save-model]").forEach(btn => {
    btn.onclick = async () => {
      const id = btn.dataset.saveModel;
      try {
        await SB.updateModelMetadata(id, { limitations: $("adm-lim-" + id).value.trim(), updated_at: new Date().toISOString() });
        await refreshModelsMeta();
        alert(`Updated ${id}.`);
      } catch (err) { alert(err.message); }
    };
  });
}

boot();
