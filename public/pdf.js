/**
 * Zero-dependency генератор PDF (A4, 100% поддержка кириллицы, таблиц и многостраничности).
 * Работает полностью офлайн без внешних CDN — рендерит чёткие A4-страницы на Canvas (2x)
 * и упаковывает их в стандартный PDF 1.4 (DCTDecode).
 */
(() => {
  const A4_W_PT = 595;
  const A4_H_PT = 842;
  const SCALE = 2; // 1190 x 1684 px — чёткий текст для чтения и печати
  const CANVAS_W = A4_W_PT * SCALE;
  const CANVAS_H = A4_H_PT * SCALE;
  const MARGIN = 64;
  const CONTENT_W = CANVAS_W - MARGIN * 2;
  const FONT_FAMILY = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif';

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }

  function bytesToBase64(bytes) {
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function buildPdfFromJpegPages(jpegBytesList) {
    const enc = new TextEncoder();
    const parts = [];
    const offsets = [0];
    let length = 0;

    function pushStr(s) {
      const b = enc.encode(s);
      parts.push(b);
      length += b.length;
    }

    function pushBytes(b) {
      parts.push(b);
      length += b.length;
    }

    function startObj(id) {
      offsets[id] = length;
      pushStr(`${id} 0 obj\n`);
    }

    pushStr("%PDF-1.4\n");
    pushBytes(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

    const pageCount = jpegBytesList.length;
    // Object IDs:
    // 1: Catalog
    // 2: Pages
    // For each page i (0..pageCount-1):
    //   imgId = 3 + i*3
    //   contentId = 4 + i*3
    //   pageId = 5 + i*3
    startObj(1);
    pushStr("<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

    const kids = [];
    for (let i = 0; i < pageCount; i++) kids.push(`${5 + i * 3} 0 R`);
    startObj(2);
    pushStr(`<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${pageCount} >>\nendobj\n`);

    for (let i = 0; i < pageCount; i++) {
      const jpg = jpegBytesList[i];
      const imgId = 3 + i * 3;
      const contentId = 4 + i * 3;
      const pageId = 5 + i * 3;

      startObj(imgId);
      pushStr(
        `<< /Type /XObject /Subtype /Image /Width ${CANVAS_W} /Height ${CANVAS_H} ` +
          `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`
      );
      pushBytes(jpg);
      pushStr("\nendstream\nendobj\n");

      const drawCmd = `q\n${A4_W_PT} 0 0 ${A4_H_PT} 0 0 cm\n/Im0 Do\nQ\n`;
      startObj(contentId);
      pushStr(`<< /Length ${drawCmd.length} >>\nstream\n${drawCmd}endstream\nendobj\n`);

      startObj(pageId);
      pushStr(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4_W_PT} ${A4_H_PT}] ` +
          `/Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
      );
    }

    const totalObjs = 2 + pageCount * 3;
    const xrefPos = length;
    pushStr(`xref\n0 ${totalObjs + 1}\n`);
    pushStr("0000000000 65535 f \n");
    for (let id = 1; id <= totalObjs; id++) {
      pushStr(String(offsets[id]).padStart(10, "0") + " 00000 n \n");
    }
    pushStr(`trailer\n<< /Size ${totalObjs + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`);

    const out = new Uint8Array(length);
    let pos = 0;
    for (const p of parts) {
      out.set(p, pos);
      pos += p.length;
    }
    return out;
  }

  class PageBuilder {
    constructor() {
      this.canvases = [];
      this.ctx = null;
      this.y = MARGIN;
      this.newPage();
    }

    newPage() {
      const c = document.createElement("canvas");
      c.width = CANVAS_W;
      c.height = CANVAS_H;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
      this.canvases.push(c);
      this.ctx = ctx;
      this.y = MARGIN;
    }

    ensureSpace(neededPx) {
      if (this.y + neededPx > CANVAS_H - MARGIN) {
        this.newPage();
      }
    }

    wrapText(text, maxWidth, font) {
      this.ctx.font = font;
      const words = String(text || "").split(/\s+/);
      const lines = [];
      let cur = "";
      for (const w of words) {
        const test = cur ? `${cur} ${w}` : w;
        if (this.ctx.measureText(test).width > maxWidth && cur) {
          lines.push(cur);
          cur = w;
        } else {
          cur = test;
        }
      }
      if (cur) lines.push(cur);
      return lines.length ? lines : [""];
    }

    drawHeader(title, subtitle) {
      const ctx = this.ctx;
      ctx.fillStyle = "#0f172a";
      ctx.font = `700 34px ${FONT_FAMILY}`;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(title, MARGIN, this.y);
      this.y += 44;

      if (subtitle) {
        ctx.fillStyle = "#64748b";
        ctx.font = `400 20px ${FONT_FAMILY}`;
        ctx.fillText(subtitle, MARGIN, this.y);
        this.y += 32;
      }

      ctx.strokeStyle = "#e2e8f0";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(MARGIN, this.y);
      ctx.lineTo(CANVAS_W - MARGIN, this.y);
      ctx.stroke();
      this.y += 22;
    }

    drawKpis(kpis) {
      this.ensureSpace(110);
      const ctx = this.ctx;
      const gap = 18;
      const boxW = (CONTENT_W - gap * (kpis.length - 1)) / kpis.length;
      const boxH = 88;

      kpis.forEach((k, i) => {
        const x = MARGIN + i * (boxW + gap);
        ctx.fillStyle = "#f8fafc";
        ctx.strokeStyle = "#e2e8f0";
        ctx.lineWidth = 2;
        ctx.fillRect(x, this.y, boxW, boxH);
        ctx.strokeRect(x, this.y, boxW, boxH);

        ctx.fillStyle = "#64748b";
        ctx.font = `500 18px ${FONT_FAMILY}`;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText(k.label, x + 16, this.y + 14);

        ctx.fillStyle = k.color || "#0f172a";
        ctx.font = `700 26px ${FONT_FAMILY}`;
        ctx.fillText(k.value, x + 16, this.y + 44);
      });
      this.y += boxH + 26;
    }

    drawSectionTitle(text) {
      this.ensureSpace(48);
      const ctx = this.ctx;
      ctx.fillStyle = "#0f172a";
      ctx.font = `700 24px ${FONT_FAMILY}`;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(text, MARGIN, this.y);
      this.y += 36;
    }

    drawTable(columns, rows) {
      const totalWeight = columns.reduce((s, c) => s + c.width, 0);
      const colWidths = columns.map((c) => (c.width / totalWeight) * CONTENT_W);
      const padX = 12;
      const padY = 12;
      const lineH = 24;

      const drawHeaderRow = () => {
        this.ensureSpace(50);
        const ctx = this.ctx;
        ctx.fillStyle = "#f1f5f9";
        ctx.fillRect(MARGIN, this.y, CONTENT_W, 44);
        ctx.strokeStyle = "#cbd5e1";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(MARGIN, this.y + 44);
        ctx.lineTo(CANVAS_W - MARGIN, this.y + 44);
        ctx.stroke();

        let x = MARGIN;
        columns.forEach((col, i) => {
          ctx.fillStyle = "#334155";
          ctx.font = `700 18px ${FONT_FAMILY}`;
          ctx.textAlign = col.align || "left";
          ctx.textBaseline = "middle";
          const tx = col.align === "right" ? x + colWidths[i] - padX : (col.align === "center" ? x + colWidths[i] / 2 : x + padX);
          ctx.fillText(col.label, tx, this.y + 22);
          x += colWidths[i];
        });
        this.y += 44;
      };

      drawHeaderRow();

      rows.forEach((row, rIdx) => {
        const cellLines = columns.map((col, i) => {
          const cell = row[i];
          const text = typeof cell === "object" && cell !== null ? cell.text : String(cell ?? "");
          const bold = typeof cell === "object" && cell !== null && cell.bold;
          const font = `${bold ? "700" : "400"} 18px ${FONT_FAMILY}`;
          return {
            lines: this.wrapText(text, colWidths[i] - padX * 2, font),
            font,
            color: (typeof cell === "object" && cell !== null && cell.color) || "#1e293b",
          };
        });

        const maxLines = Math.max(...cellLines.map((c) => c.lines.length), 1);
        const rowH = maxLines * lineH + padY * 2;

        if (this.y + rowH > CANVAS_H - MARGIN) {
          this.newPage();
          drawHeaderRow();
        }

        const ctx = this.ctx;
        if (rIdx % 2 === 1) {
          ctx.fillStyle = "#f8fafc";
          ctx.fillRect(MARGIN, this.y, CONTENT_W, rowH);
        }

        let x = MARGIN;
        columns.forEach((col, i) => {
          const cInfo = cellLines[i];
          ctx.fillStyle = cInfo.color;
          ctx.font = cInfo.font;
          ctx.textAlign = col.align || "left";
          ctx.textBaseline = "top";
          const tx = col.align === "right" ? x + colWidths[i] - padX : (col.align === "center" ? x + colWidths[i] / 2 : x + padX);
          cInfo.lines.forEach((line, lIdx) => {
            ctx.fillText(line, tx, this.y + padY + lIdx * lineH);
          });
          x += colWidths[i];
        });

        ctx.strokeStyle = "#e2e8f0";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(MARGIN, this.y + rowH);
        ctx.lineTo(CANVAS_W - MARGIN, this.y + rowH);
        ctx.stroke();

        this.y += rowH;
      });
      this.y += 22;
    }

    toPdfBase64() {
      const jpegs = this.canvases.map((c) => {
        const dataUrl = c.toDataURL("image/jpeg", 0.9);
        const b64 = dataUrl.split(",")[1];
        return base64ToBytes(b64);
      });
      const pdfBytes = buildPdfFromJpegPages(jpegs);
      return bytesToBase64(pdfBytes);
    }
  }

  window.LocalPdfEngine = { PageBuilder };
})();
