"use strict";

const Exports = (() => {
  function downloadBlob(blob, filename) {
    const a = document.createElement("a");
    const href = URL.createObjectURL(blob);
    a.href = href;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 2000);
  }

  function safeFilename(name, fallback) {
    const clean = String(name || fallback || "export")
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .slice(0, 60);
    return clean || "export";
  }

  function exportCanvasPng(canvas, filename) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(blob => {
        if (!blob) return reject(new Error("Could not generate PNG image."));
        downloadBlob(blob, safeFilename(filename, "detection") + ".png");
        resolve();
      }, "image/png");
    });
  }

  function csvCell(value) {
    let s = value === null || value === undefined ? "" : String(value);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  }

  function exportCsv(headers, rows, filename) {
    const lines = [headers.map(csvCell).join(",")];
    for (const row of rows) lines.push(row.map(csvCell).join(","));
    const blob = new Blob([lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    downloadBlob(blob, safeFilename(filename, "report") + ".csv");
  }

  function pdfEsc(str) {
    return String(str || "")
      .replace(/[^\x20-\x7E]/g, " ")
      .replace(/\\/g, "\\\\")
      .replace(/\(/g, "\\(")
      .replace(/\)/g, "\\)");
  }

  function canvasToJpegBytes(canvas, maxW = 960, quality = 0.85) {
    const scale = Math.min(1, maxW / Math.max(1, canvas.width));
    const off = document.createElement("canvas");
    off.width = Math.max(1, Math.round(canvas.width * scale));
    off.height = Math.max(1, Math.round(canvas.height * scale));
    const ctx = off.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, off.width, off.height);
    ctx.drawImage(canvas, 0, 0, off.width, off.height);
    const b64 = off.toDataURL("image/jpeg", quality).split(",")[1];
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { bytes, width: off.width, height: off.height };
  }

  function exportDetectionPdf(info) {
    const enc = new TextEncoder();
    const img = canvasToJpegBytes(info.canvas);
    const maxDrawW = 512, maxDrawH = 290;
    const drawScale = Math.min(maxDrawW / img.width, maxDrawH / img.height);
    const dw = Math.round(img.width * drawScale * 100) / 100;
    const dh = Math.round(img.height * drawScale * 100) / 100;
    const dx = Math.round((50 + (maxDrawW - dw) / 2) * 100) / 100;
    const dy = Math.round((664 - dh) * 100) / 100;

    const lines = [];
    const txt = (x, y, size, s) =>
      lines.push(`BT /F1 ${size} Tf ${x} ${y} Td (${pdfEsc(s)}) Tj ET`);

    txt(50, 756, 17, info.title || "Object Detection Report");
    txt(50, 738, 9.5, `Generated: ${info.createdAt || new Date().toLocaleString()}`);
    txt(50, 718, 10, `Model: ${info.modelLabel}  |  Input: ${info.inputType}  |  Threshold: ${info.thresholdPct}%`);
    txt(50, 703, 10, `File: ${info.filename || "captured"}  |  Objects: ${info.boxes.length}  |  Avg Conf: ${info.avgConfLabel}  |  Time: ${info.inferenceMs} ms`);
    const countsText = Object.entries(info.classCounts || {})
      .map(([k, v]) => `${k}: ${v}`).join(", ") || "None (0 objects detected)";
    txt(50, 688, 9.5, `Class Counts: ${countsText}`);

    lines.push(`q ${dw} 0 0 ${dh} ${dx} ${dy} cm /Im0 Do Q`);

    let y = dy - 26;
    txt(50, y, 11, "Detected Objects");
    y -= 15;
    txt(50, y, 9, "#   Label                Model                 Conf     Box [x1, y1, x2, y2]");
    y -= 5;
    lines.push(`50 ${y} m 562 ${y} l S`);
    y -= 13;

    if (!info.boxes.length) {
      txt(50, y, 9.5, "No objects exceeded the selected confidence threshold.");
    } else {
      const cap = 22;
      info.boxes.slice(0, cap).forEach((b, idx) => {
        if (y < 48) return;
        const row =
          String(idx + 1).padEnd(4) +
          String(b.label).slice(0, 20).padEnd(21) +
          String(b.model || b.modelId || "").slice(0, 20).padEnd(22) +
          (Math.round(b.score * 100) + "%").padEnd(9) +
          `[${Math.round(b.left)}, ${Math.round(b.top)}, ${Math.round(b.right)}, ${Math.round(b.bottom)}]`;
        txt(50, y, 8.2, row);
        y -= 12.5;
      });
      if (info.boxes.length > cap && y >= 48) {
        txt(50, y, 8.5, `...and ${info.boxes.length - cap} more detection(s). Export CSV for the full table.`);
      }
    }
    txt(50, 28, 8, "Processed locally in-browser via ONNX Runtime Web (YOLO11n).");

    const streamBytes = enc.encode(lines.join("\n"));
    const chunks = [];
    const offsets = [0];
    let pos = 0;
    const pushBytes = b => { chunks.push(b); pos += b.length; };
    const pushStr = s => pushBytes(enc.encode(s));
    const startObj = n => { offsets[n] = pos; pushStr(`${n} 0 obj\n`); };

    pushStr("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
    startObj(1); pushStr("<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
    startObj(2); pushStr("<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");
    startObj(3);
    pushStr("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> /XObject << /Im0 5 0 R >> >> /Contents 6 0 R >>\nendobj\n");
    startObj(4); pushStr("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");
    startObj(5);
    pushStr(`<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${img.bytes.length} >>\nstream\n`);
    pushBytes(img.bytes);
    pushStr("\nendstream\nendobj\n");
    startObj(6);
    pushStr(`<< /Length ${streamBytes.length} >>\nstream\n`);
    pushBytes(streamBytes);
    pushStr("\nendstream\nendobj\n");

    const xrefPos = pos;
    pushStr("xref\n0 7\n0000000000 65535 f \n");
    for (let i = 1; i <= 6; i++) {
      pushStr(String(offsets[i]).padStart(10, "0") + " 00000 n \n");
    }
    pushStr(`trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);

    downloadBlob(new Blob(chunks, { type: "application/pdf" }), safeFilename(info.outName, "detection-report") + ".pdf");
  }

  return { exportCanvasPng, exportCsv, exportDetectionPdf, safeFilename };
})();
