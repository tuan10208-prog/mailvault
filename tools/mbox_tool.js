/**
 * ExhibitSeal (MailVault Legal & Tax Edition) — In-Browser .EML & .MBOX to Bates PDF + SHA-256 Engine
 * 100% client-side, zero server upload, zero external dependencies, zero unsafe innerHTML.
 */
(function (root) {
  "use strict";

  const PAPER_SIZES = Object.freeze({
    A4: Object.freeze({ width: 595.28, height: 841.89, label: "A4 (210 x 297 mm)" }),
    Letter: Object.freeze({ width: 612.0, height: 792.0, label: "US Letter (8.5 x 11 in)" })
  });

  // Compact Helvetica (Regular) approximate character widths in 1/1000 em for ASCII 32..126
  const HELVETICA_WIDTHS = [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
    1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
    667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
    333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
    556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584
  ];

  const HTML_NAMED_ENTITIES = Object.freeze({
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    ndash: "-",
    mdash: "--",
    hellip: "...",
    copy: "(c)",
    reg: "(R)",
    trade: "(TM)",
    euro: "EUR",
    pound: "GBP",
    yen: "JPY",
    bull: "*",
    lsquo: "'",
    rsquo: "'",
    ldquo: '"',
    rdquo: '"'
  });

  /**
   * Transliterate UTF-8 text (including Vietnamese diacritics & smart punctuation)
   * into safe printable PDF WinAnsi/ASCII characters for Type1 Helvetica fonts.
   */
  function transliterateToPdfAscii(input) {
    if (input === null || input === undefined) return "";
    let s = String(input)
      .replace(/[\u200B-\u200D\uFEFF]/g, "")
      .replace(/\r\n?/g, "\n")
      .replace(/\t/g, "  ")
      .replace(/[\u2013\u2014\u2212]/g, "-")
      .replace(/[\u2018\u2019\u201A]/g, "'")
      .replace(/[\u201C\u201D\u201E]/g, '"')
      .replace(/\u2026/g, "...")
      .replace(/\u2022/g, "*")
      .replace(/\u00A0/g, " ")
      .replace(/\u20AB/g, "VND")
      .replace(/\u20AC/g, "EUR ")
      .replace(/\u00A3/g, "GBP ")
      .replace(/\u00A5/g, "JPY ")
      .replace(/\u2192/g, "->")
      .replace(/\u2190/g, "<-")
      .replace(/\u2264/g, "<=")
      .replace(/\u2265/g, ">=")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D");

    s = s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    return s.replace(/[^\x0A\x20-\x7E]/g, "?");
  }

  function escapePdfLiteral(asciiStr) {
    return String(asciiStr)
      .replace(/\\/g, "\\\\")
      .replace(/\(/g, "\\(")
      .replace(/\)/g, "\\)");
  }

  function measureTextWidth(text, fontSize, isBold) {
    const scale = isBold ? 1.05 : 1.0;
    let total = 0;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      const idx = code >= 32 && code <= 126 ? code - 32 : 31; // fallback '?'
      total += HELVETICA_WIDTHS[idx] || 556;
    }
    return (total / 1000) * fontSize * scale;
  }

  function wrapLines(text, maxWidthPt, fontSize, isBold) {
    const clean = transliterateToPdfAscii(text);
    const paragraphs = clean.split("\n");
    const out = [];

    for (const para of paragraphs) {
      if (!para.trim()) {
        out.push("");
        continue;
      }
      const words = para.split(/\s+/);
      let line = "";
      for (const word of words) {
        if (!word) continue;
        const candidate = line ? `${line} ${word}` : word;
        if (measureTextWidth(candidate, fontSize, isBold) <= maxWidthPt) {
          line = candidate;
        } else {
          if (line) {
            out.push(line);
            line = "";
          }
          if (measureTextWidth(word, fontSize, isBold) <= maxWidthPt) {
            line = word;
          } else {
            // Hard-split oversized tokens (URLs, Message-IDs, hashes)
            let chunk = "";
            for (let i = 0; i < word.length; i += 1) {
              const next = chunk + word[i];
              if (measureTextWidth(next, fontSize, isBold) > maxWidthPt && chunk) {
                out.push(chunk);
                chunk = word[i];
              } else {
                chunk = next;
              }
            }
            line = chunk;
          }
        }
      }
      if (line) out.push(line);
    }
    return out.length ? out : [""];
  }

  function safeTextDecode(bytes, charset) {
    const requested = (charset || "utf-8")
      .trim()
      .toLowerCase()
      .replace(/^["']|["']$/g, "")
      .split("*")[0]
      .trim();
    const candidates = [requested || "utf-8", "utf-8", "iso-8859-1"];
    for (const enc of candidates) {
      try {
        return new TextDecoder(enc, { fatal: false }).decode(bytes);
      } catch (_err) {
        // try next fallback encoding
      }
    }
    let fallback = "";
    for (let i = 0; i < bytes.length; i += 1) {
      fallback += String.fromCharCode(bytes[i]);
    }
    return fallback;
  }

  function decodeBase64ToBytes(b64) {
    const stripped = String(b64 || "").replace(/[^A-Za-z0-9+/=]/g, "");
    if (!stripped) return new Uint8Array(0);

    // Strip any '=' padding (including malformed/misplaced '=' like SGVsbG8=== or SGVsbG8=A)
    const eqIndex = stripped.indexOf("=");
    let payload = eqIndex >= 0 ? stripped.slice(0, eqIndex) : stripped;
    if (!payload) return new Uint8Array(0);

    const mod = payload.length % 4;
    if (mod === 1) {
      payload = payload.slice(0, -1);
    } else if (mod === 2) {
      payload += "==";
    } else if (mod === 3) {
      payload += "=";
    }
    if (!payload) return new Uint8Array(0);

    try {
      if (typeof atob === "function") {
        const bin = atob(payload);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) {
          out[i] = bin.charCodeAt(i);
        }
        return out;
      }
      if (typeof Buffer !== "undefined") {
        return new Uint8Array(Buffer.from(payload, "base64"));
      }
    } catch (_err) {
      return new TextEncoder().encode(String(b64 || ""));
    }
    return new TextEncoder().encode(String(b64 || ""));
  }

  function decodeQuotedPrintableToBytes(qpText, underscoreAsSpace) {
    const raw = String(qpText || "").replace(/=\r?\n/g, "");
    const bytes = [];
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      if (ch === "=" && i + 2 < raw.length && /^[0-9A-Fa-f]{2}$/.test(raw.slice(i + 1, i + 3))) {
        bytes.push(parseInt(raw.slice(i + 1, i + 3), 16));
        i += 2;
      } else if (underscoreAsSpace && ch === "_") {
        bytes.push(0x20);
      } else {
        const code = raw.charCodeAt(i);
        bytes.push(code <= 0xff ? code : 0x3f);
      }
    }
    return new Uint8Array(bytes);
  }

  /**
   * Decode RFC-2047 encoded words (=?UTF-8?B?...?= and =?UTF-8?Q?...?=).
   */
  function decodeRfc2047(value) {
    if (!value) return "";
    // Collapse whitespace between adjacent encoded-words per RFC 2047 Section 6.2
    const collapsed = String(value).replace(/(\?=)\s+(=\?)/g, "$1$2");
    return collapsed.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, charset, enc, payload) => {
      const upper = enc.toUpperCase();
      if (upper === "B") {
        return safeTextDecode(decodeBase64ToBytes(payload), charset);
      }
      return safeTextDecode(decodeQuotedPrintableToBytes(payload, true), charset);
    });
  }

  function stripTagBlockLinear(html, tagName) {
    const source = String(html || "");
    const lower = source.toLowerCase();
    const openNeedle = `<${tagName}`;
    const closeNeedle = `</${tagName}`;
    let out = "";
    let cursor = 0;

    while (cursor < source.length) {
      const openIdx = lower.indexOf(openNeedle, cursor);
      if (openIdx === -1) {
        out += source.slice(cursor);
        break;
      }
      const nextChar = lower[openIdx + openNeedle.length] || "";
      if (nextChar && !/[\s>/]/.test(nextChar)) {
        out += source.slice(cursor, openIdx + openNeedle.length);
        cursor = openIdx + openNeedle.length;
        continue;
      }
      out += source.slice(cursor, openIdx);
      const openEnd = source.indexOf(">", openIdx + openNeedle.length);
      if (openEnd === -1) {
        // Unclosed tag at EOF: drop safely in O(N)
        break;
      }
      const closeIdx = lower.indexOf(closeNeedle, openEnd + 1);
      if (closeIdx === -1) {
        // Unclosed block tag (<style> without </style>): drop safely in O(N)
        break;
      }
      const closeEnd = source.indexOf(">", closeIdx + closeNeedle.length);
      cursor = closeEnd === -1 ? source.length : closeEnd + 1;
    }
    return out;
  }

  function decodeHtmlToPlainText(html) {
    let s = stripTagBlockLinear(html, "head");
    s = stripTagBlockLinear(s, "style");
    s = stripTagBlockLinear(s, "script");
    s = s
      .replace(/<\s*br\s*\/?>/gi, "\n")
      .replace(/<\/\s*(?:p|div|tr|li|h[1-6]|blockquote)\s*>/gi, "\n")
      .replace(/<\s*li\b[^>]*>/gi, "* ")
      .replace(/<[^<>]*>/g, "");

    s = s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, ent) => {
      if (ent.startsWith("#x") || ent.startsWith("#X")) {
        const code = parseInt(ent.slice(2), 16);
        return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
      }
      if (ent.startsWith("#")) {
        const code = parseInt(ent.slice(1), 10);
        return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
      }
      return HTML_NAMED_ENTITIES[ent.toLowerCase()] ?? full;
    });

    return s.replace(/\n{3,}/g, "\n\n").trim();
  }

  function parseHeaderBlock(rawHeaderBlock) {
    const unfolded = String(rawHeaderBlock || "").replace(/\r?\n[ \t]+/g, " ");
    const lines = unfolded.split(/\r?\n/);
    const headers = Object.create(null);

    for (const line of lines) {
      const idx = line.indexOf(":");
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim().toLowerCase();
      const val = line.slice(idx + 1).trim();
      if (!headers[key]) {
        headers[key] = val;
      } else {
        headers[key] += `, ${val}`;
      }
    }
    return headers;
  }

  function extractParam(headerValue, paramName) {
    if (!headerValue) return "";
    const rx = new RegExp(`(?:^|;)\\s*${paramName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^;\\s]*))`, "i");
    const m = rx.exec(headerValue);
    if (!m) return "";
    return (m[1] ?? m[2] ?? m[3] ?? "").trim();
  }

  function decodeTransferBody(rawBody, transferEncoding, charset) {
    const enc = String(transferEncoding || "").trim().toLowerCase();
    if (enc === "base64") {
      return safeTextDecode(decodeBase64ToBytes(rawBody), charset);
    }
    if (enc === "quoted-printable") {
      return safeTextDecode(decodeQuotedPrintableToBytes(rawBody, false), charset);
    }
    return String(rawBody || "");
  }

  function parseMimeEntity(rawEntity, depth = 0) {
    const normalized = String(rawEntity || "").replace(/\r\n/g, "\n");
    const splitMatch = /\n\n/.exec(normalized);
    const headerBlock = splitMatch ? normalized.slice(0, splitMatch.index) : normalized;
    const bodyBlock = splitMatch ? normalized.slice(splitMatch.index + 2) : "";

    const headers = parseHeaderBlock(headerBlock);
    const contentType = headers["content-type"] || "text/plain; charset=utf-8";
    const transferEnc = headers["content-transfer-encoding"] || "7bit";
    const disposition = headers["content-disposition"] || "";
    const mediaType = contentType.split(";")[0].trim().toLowerCase();
    const charset = extractParam(contentType, "charset") || "utf-8";
    const boundary = extractParam(contentType, "boundary");

    const attachments = [];
    const plainTexts = [];
    const htmlTexts = [];

    if (mediaType.startsWith("multipart/") && boundary && depth < 10) {
      const escapedBoundary = boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const boundaryRx = new RegExp(`^--${escapedBoundary}(--)?[ \\t]*$`, "gm");
      const matches = [];
      let m;
      while ((m = boundaryRx.exec(bodyBlock)) !== null) {
        matches.push({ index: m.index, end: m.index + m[0].length, isClose: Boolean(m[1]) });
      }
      for (let i = 0; i < matches.length; i += 1) {
        if (matches[i].isClose) break;
        const start = matches[i].end;
        const stop = i + 1 < matches.length ? matches[i + 1].index : bodyBlock.length;
        const part = bodyBlock.slice(start, stop).replace(/^\n/, "");
        if (!part.trim()) continue;
        const parsedPart = parseMimeEntity(part, depth + 1);
        for (const t of parsedPart.plainTexts) plainTexts.push(t);
        for (const h of parsedPart.htmlTexts) htmlTexts.push(h);
        for (const a of parsedPart.attachments) attachments.push(a);
      }
    } else if (mediaType === "message/rfc822") {
      const dispName = extractParam(disposition, "filename") || extractParam(contentType, "name");
      const label = dispName ? decodeRfc2047(dispName) : "Forwarded message (.eml)";
      attachments.push(label);
      if (depth < 10) {
        const inner = parseMimeEntity(bodyBlock, depth + 1);
        const innerHdrs = inner.headers || {};
        const fwdMeta = [
          innerHdrs["subject"] ? `Subject: ${decodeRfc2047(innerHdrs["subject"])}` : "",
          innerHdrs["from"] ? `From: ${decodeRfc2047(innerHdrs["from"])}` : "",
          innerHdrs["date"] ? `Date: ${innerHdrs["date"]}` : ""
        ].filter(Boolean);
        const innerBody = inner.plainTexts.length
          ? inner.plainTexts.join("\n\n")
          : inner.htmlTexts.join("\n\n");
        const summary = [
          `[Forwarded Message: ${label}]`,
          ...fwdMeta,
          innerBody ? `\n${innerBody}` : ""
        ]
          .filter(Boolean)
          .join("\n");
        if (summary.trim()) plainTexts.push(summary.trim());
        for (const a of inner.attachments) attachments.push(a);
      }
    } else {
      const dispName = extractParam(disposition, "filename") || extractParam(contentType, "name");
      const isAttachment = /^attachment\b/i.test(disposition) || (dispName && !mediaType.startsWith("text/"));
      if (isAttachment) {
        attachments.push(decodeRfc2047(dispName || `unnamed_${mediaType.replace("/", ".")}`));
      } else if (mediaType === "text/plain" || !mediaType) {
        const decoded = decodeTransferBody(bodyBlock, transferEnc, charset).trim();
        if (decoded) plainTexts.push(decoded);
      } else if (mediaType === "text/html") {
        const decodedHtml = decodeTransferBody(bodyBlock, transferEnc, charset);
        const asText = decodeHtmlToPlainText(decodedHtml);
        if (asText) htmlTexts.push(asText);
      }
    }

    return { headers, plainTexts, htmlTexts, attachments };
  }

  function formatDateUtc(rawDate) {
    if (!rawDate) return "";
    const parsed = new Date(rawDate);
    if (Number.isNaN(parsed.getTime())) {
      return rawDate.trim();
    }
    return parsed.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
  }

  /**
   * Split raw .mbox or single .eml text into individual RFC-5322 email chunks.
   */
  function splitMboxOrEml(rawText, sourceFilename = "input.eml") {
    const normalized = String(rawText || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    if (!normalized.trim()) return [];

    // An .eml file is strictly 1 RFC-5322 message; never split on body "From " lines.
    if (/\.eml$/i.test(String(sourceFilename || "").trim())) {
      return [{ raw: normalized.trim(), sourceFile: sourceFilename }];
    }

    const lines = normalized.split("\n");
    const chunks = [];
    let currentLines = [];
    let foundMboxEnvelope = false;

    const RFC4155_ENVELOPE_RX = /^From \S+ .*\b(?:19|20)\d{2}\b/;
    const GENUINE_HEADER_RX = /^(?:Return-Path|Delivered-To|Received|From|To|Cc|Date|Subject|Message-ID|MIME-Version|Content-Type|X-Gmail-Labels|X-GM-THRID):\s*/i;

    const looksLikeHeaderAhead = (startIdx) => {
      for (let j = startIdx + 1; j < Math.min(startIdx + 8, lines.length); j += 1) {
        const candidate = lines[j];
        if (!candidate.trim()) return false;
        if (GENUINE_HEADER_RX.test(candidate)) return true;
      }
      return false;
    };

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const atBoundaryPosition = i === 0 || lines[i - 1].trim() === "";
      if (atBoundaryPosition && RFC4155_ENVELOPE_RX.test(line) && looksLikeHeaderAhead(i)) {
        foundMboxEnvelope = true;
        if (currentLines.length > 0) {
          const joined = currentLines.join("\n").trim();
          if (joined) chunks.push({ raw: joined, sourceFile: sourceFilename });
          currentLines = [];
        }
        continue; // strip MBOX "From " separator line
      }
      // Unescape MBOXO/MBOXRD ">From " body quoting when parsing MBOX files
      if (foundMboxEnvelope && /^>+From\s/.test(line)) {
        currentLines.push(line.slice(1));
      } else {
        currentLines.push(line);
      }
    }

    if (currentLines.length > 0) {
      const joined = currentLines.join("\n").trim();
      if (joined) chunks.push({ raw: joined, sourceFile: sourceFilename });
    }

    return chunks;
  }

  function parseSingleEmailMessage(rawMessage, index, sourceFile = "message.eml") {
    const parsed = parseMimeEntity(rawMessage, 0);
    const h = parsed.headers;
    const subject = decodeRfc2047(h["subject"] || "(No Subject)");
    const from = decodeRfc2047(h["from"] || "(Unknown Sender)");
    const to = decodeRfc2047(h["to"] || "");
    const cc = decodeRfc2047(h["cc"] || "");
    const dateRaw = h["date"] || "";
    const dateUtc = formatDateUtc(dateRaw);
    const messageId = (h["message-id"] || "").trim();

    let body = "";
    if (parsed.plainTexts.length > 0) {
      body = parsed.plainTexts.join("\n\n---\n\n");
    } else if (parsed.htmlTexts.length > 0) {
      body = parsed.htmlTexts.join("\n\n---\n\n");
    } else {
      body = "(No readable text/plain or text/html body found in message.)";
    }

    return {
      index,
      sourceFile,
      subject,
      from,
      to,
      cc,
      dateRaw,
      dateUtc,
      messageId,
      attachments: parsed.attachments,
      body: body.replace(/\n{3,}/g, "\n\n").trim(),
      rawMessage
    };
  }

  async function sha256Hex(uint8OrString) {
    const bytes =
      uint8OrString instanceof Uint8Array
        ? uint8OrString
        : new TextEncoder().encode(String(uint8OrString || ""));

    if (typeof globalThis !== "undefined" && globalThis.crypto && globalThis.crypto.subtle) {
      const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
      const arr = new Uint8Array(digest);
      let hex = "";
      for (let i = 0; i < arr.length; i += 1) {
        hex += arr[i].toString(16).padStart(2, "0");
      }
      return hex;
    }

    throw new Error("WebCrypto subtle.digest('SHA-256') is unavailable in this environment.");
  }

  async function parseEmailFiles(fileEntries) {
    const parsedMessages = [];
    for (const entry of fileEntries || []) {
      const chunks = splitMboxOrEml(entry.text, entry.name);
      for (const chunk of chunks) {
        const msg = parseSingleEmailMessage(chunk.raw, parsedMessages.length + 1, chunk.sourceFile);
        msg.sourceSha256 = await sha256Hex(msg.rawMessage);
        parsedMessages.push(msg);
      }
    }
    return parsedMessages;
  }

  function formatBatesNumber(prefix, num, padWidth) {
    const safePrefix = transliterateToPdfAscii(prefix || "EXHIBIT-").trim() || "EXHIBIT-";
    const width = Math.max(4, padWidth || 4);
    return `${safePrefix}${String(num).padStart(width, "0")}`;
  }

  /**
   * Build a pure-JS PDF 1.4 binder with Table of Contents, full headers,
   * word-wrapped body text, sequential Bates footer stamping, and exact byte-offset xref.
   */
  function buildBatesPdf(messages, options = {}) {
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new Error("At least one parsed email is required to build a Bates PDF.");
    }

    const paperKey = PAPER_SIZES[options.paperSize] ? options.paperSize : "A4";
    const paper = PAPER_SIZES[paperKey];
    const batesPrefix = String(options.batesPrefix || "EXHIBIT-");
    const parsedStart = Number.parseInt(options.startNumber, 10);
    const startNumber = Number.isFinite(parsedStart) && parsedStart >= 1 ? parsedStart : 1;

    const marginX = 46;
    const topY = paper.height - 46;
    const bottomY = 54;
    const contentWidth = paper.width - marginX * 2;
    const padWidth = Math.max(4, String(startNumber + messages.length * 10).length);

    // 1. Lay out all email pages first so exact Bates Ranges are known for TOC & manifest
    const emailPageSpecs = [];
    const emailMeta = [];
    let currentBatesCounter = startNumber;

    for (let idx = 0; idx < messages.length; idx += 1) {
      const msg = messages[idx];
      const emailStartBates = currentBatesCounter;

      const headerFields = [
        ["Subject", msg.subject],
        ["From", msg.from],
        ["To", msg.to || "(Undisclosed)"],
        ...(msg.cc ? [["Cc", msg.cc]] : []),
        ["Date (UTC)", msg.dateUtc || msg.dateRaw || "(Unknown)"],
        ...(msg.messageId ? [["Message-ID", msg.messageId]] : []),
        ...(msg.attachments && msg.attachments.length
          ? [["Attachments", msg.attachments.join(", ")]]
          : [])
      ];

      const wrappedHeaders = [];
      for (const [label, val] of headerFields) {
        const lines = wrapLines(`${label}: ${val}`, contentWidth - 18, 9.5, false);
        for (let li = 0; li < lines.length; li += 1) {
          wrappedHeaders.push({ text: lines[li], isFirst: li === 0, label });
        }
      }

      const bodyLines = wrapLines(msg.body, contentWidth, 10, false);

      // Render email across 1+ pages (paginating long header lists & body lines cleanly above bottomY)
      const emailPagesStartIdx = emailPageSpecs.length;
      let headerCursor = 0;
      let bodyCursor = 0;
      let isFirstEmailPage = true;

      while (isFirstEmailPage || headerCursor < wrappedHeaders.length || bodyCursor < bodyLines.length) {
        const batesLabel = formatBatesNumber(batesPrefix, currentBatesCounter, padWidth);
        currentBatesCounter += 1;

        const ops = [];
        let y = topY;

        // Top running header
        ops.push("0.45 0.50 0.58 rg");
        ops.push(`BT /F1 8 Tf ${marginX} ${y.toFixed(2)} Td (${escapePdfLiteral("ExhibitSeal (MailVault Legal & Tax Edition) | Local Discovery Binder")}) Tj ET`);
        ops.push(`BT /F3 8.5 Tf ${(paper.width - marginX - measureTextWidth(batesLabel, 8.5, true)).toFixed(2)} ${y.toFixed(2)} Td (${escapePdfLiteral(batesLabel)}) Tj ET`);
        y -= 8;
        ops.push("0.82 0.85 0.90 RG 0.6 w");
        ops.push(`${marginX} ${y.toFixed(2)} m ${(paper.width - marginX).toFixed(2)} ${y.toFixed(2)} l S`);
        y -= 16;

        if (headerCursor < wrappedHeaders.length) {
          // Paginated Email Header Card (guaranteed >= bottomY + 18)
          const headerBoxPadding = 8;
          const lineLeading = 12.5;
          const overhead = 28.5; // title offset + bottom padding
          const maxFit = Math.max(1, Math.floor((y - (bottomY + 18) - overhead) / lineLeading));
          const takeCount = Math.min(wrappedHeaders.length - headerCursor, maxFit);
          const boxHeight = overhead + takeCount * lineLeading;
          const boxBottom = y - boxHeight;

          ops.push("0.95 0.96 0.99 rg 0.80 0.84 0.92 RG 0.7 w");
          ops.push(`${marginX} ${boxBottom.toFixed(2)} ${contentWidth.toFixed(2)} ${boxHeight.toFixed(2)} re B`);

          let hy = y - headerBoxPadding - 10;
          ops.push("0.12 0.11 0.29 rg");
          const titleLine = isFirstEmailPage
            ? `Exhibit Email #${idx + 1}   |   Source: ${transliterateToPdfAscii(msg.sourceFile)}`
            : `Exhibit Email #${idx + 1} (Headers Continued)   |   Source: ${transliterateToPdfAscii(msg.sourceFile)}`;
          ops.push(`BT /F2 10.5 Tf ${(marginX + 9).toFixed(2)} ${hy.toFixed(2)} Td (${escapePdfLiteral(titleLine)}) Tj ET`);
          hy -= 15;

          ops.push("0.08 0.11 0.16 rg");
          for (let h = 0; h < takeCount; h += 1) {
            const hLine = wrappedHeaders[headerCursor + h];
            ops.push(`BT /F1 9.5 Tf ${(marginX + 9).toFixed(2)} ${hy.toFixed(2)} Td (${escapePdfLiteral(hLine.text)}) Tj ET`);
            hy -= lineLeading;
          }

          headerCursor += takeCount;
          y = boxBottom - 16;
          isFirstEmailPage = false;
        } else {
          ops.push("0.30 0.35 0.45 rg");
          const contTitle = `Exhibit Email #${idx + 1} (Continued) - ${transliterateToPdfAscii(msg.subject).slice(0, 65)}`;
          ops.push(`BT /F2 9.5 Tf ${marginX} ${y.toFixed(2)} Td (${escapePdfLiteral(contTitle)}) Tj ET`);
          y -= 16;
          isFirstEmailPage = false;
        }

        // Body lines render only after all header lines have been placed
        if (headerCursor >= wrappedHeaders.length) {
          ops.push("0.06 0.09 0.16 rg");
          const bodyLeading = 13.5;
          while (bodyCursor < bodyLines.length && y >= bottomY + 18) {
            const line = bodyLines[bodyCursor];
            if (line.length > 0) {
              ops.push(`BT /F1 10 Tf ${marginX} ${y.toFixed(2)} Td (${escapePdfLiteral(line)}) Tj ET`);
            }
            y -= bodyLeading;
            bodyCursor += 1;
          }
        }

        emailPageSpecs.push({
          ops,
          batesLabel,
          isToc: false
        });
      }

      const emailEndBates = currentBatesCounter - 1;
      const startCode = formatBatesNumber(batesPrefix, emailStartBates, padWidth);
      const endCode = formatBatesNumber(batesPrefix, emailEndBates, padWidth);
      const batesRange = startCode === endCode ? startCode : `${startCode} - ${endCode}`;

      emailMeta.push({
        index: idx + 1,
        batesStart: startCode,
        batesEnd: endCode,
        batesRange,
        pageCount: emailPageSpecs.length - emailPagesStartIdx,
        dateUtc: msg.dateUtc || msg.dateRaw || "",
        from: msg.from,
        to: msg.to,
        cc: msg.cc,
        subject: msg.subject,
        messageId: msg.messageId,
        attachments: msg.attachments || [],
        sourceFile: msg.sourceFile,
        sourceSha256: msg.sourceSha256 || ""
      });
    }

    // 2. Build Table of Contents pages (capped preview lines + placedOnPage guard prevent infinite loop)
    const truncateForToc = (val, maxLen) => {
      const compact = String(val || "").replace(/\s+/g, " ").trim();
      return compact.length > maxLen ? `${compact.slice(0, maxLen - 3)}...` : compact;
    };

    const tocPageSpecs = [];
    const tocRowLeading = 13;
    let tocCursor = 0;
    let tocPageNum = 1;

    while (tocCursor < emailMeta.length || tocPageSpecs.length === 0) {
      const ops = [];
      let y = topY;

      ops.push("0.12 0.11 0.29 rg");
      ops.push(`BT /F2 16 Tf ${marginX} ${y.toFixed(2)} Td (${escapePdfLiteral("EXHIBITSEAL LEGAL DISCOVERY BINDER")}) Tj ET`);
      y -= 18;
      ops.push("0.28 0.33 0.42 rg");
      ops.push(`BT /F1 10 Tf ${marginX} ${y.toFixed(2)} Td (${escapePdfLiteral("MailVault Legal & Tax Edition by Aurelia Labs | Table of Contents (100% Local Conversion)")}) Tj ET`);
      y -= 15;

      const summaryRange =
        emailMeta.length > 0
          ? `${emailMeta[0].batesStart} to ${emailMeta[emailMeta.length - 1].batesEnd}`
          : "N/A";
      const metaLine = `Total Emails: ${emailMeta.length}   |   Bates Range: ${summaryRange}   |   Paper: ${paperKey}   |   Generated: ${new Date().toISOString()}`;
      ops.push(`BT /F3 8.5 Tf ${marginX} ${y.toFixed(2)} Td (${escapePdfLiteral(metaLine)}) Tj ET`);
      y -= 10;
      ops.push("0.26 0.22 0.79 RG 1.2 w");
      ops.push(`${marginX} ${y.toFixed(2)} m ${(paper.width - marginX).toFixed(2)} ${y.toFixed(2)} l S`);
      y -= 18;

      if (tocPageNum > 1) {
        ops.push("0.30 0.35 0.45 rg");
        ops.push(`BT /F2 9.5 Tf ${marginX} ${y.toFixed(2)} Td (${escapePdfLiteral(`Table of Contents (Continued - Page ${tocPageNum})`)}) Tj ET`);
        y -= 16;
      }

      let placedOnPage = 0;
      while (tocCursor < emailMeta.length) {
        const entry = emailMeta[tocCursor];
        const tocFrom = truncateForToc(entry.from, 160);
        const tocSubject = truncateForToc(entry.subject, 240);
        const headerRow = `${entry.index}. [${entry.batesRange}]  ${entry.dateUtc || "No Date"}  |  ${tocFrom}`;
        const wrappedHeader = wrapLines(headerRow, contentWidth, 9.2, true);
        const wrappedSubject = wrapLines(`   Subject: ${tocSubject}`, contentWidth, 9.2, false);
        const neededHeight = (wrappedHeader.length + wrappedSubject.length) * tocRowLeading + 6;

        if (y - neededHeight < bottomY + 18 && placedOnPage > 0) {
          break;
        }

        ops.push("0.12 0.11 0.29 rg");
        for (const hl of wrappedHeader) {
          if (y < bottomY + 18 && placedOnPage > 0) break;
          ops.push(`BT /F2 9.2 Tf ${marginX} ${y.toFixed(2)} Td (${escapePdfLiteral(hl)}) Tj ET`);
          y -= tocRowLeading;
        }
        ops.push("0.20 0.25 0.33 rg");
        for (const sl of wrappedSubject) {
          if (y < bottomY + 18 && placedOnPage > 0) break;
          ops.push(`BT /F1 9.2 Tf ${marginX} ${y.toFixed(2)} Td (${escapePdfLiteral(sl)}) Tj ET`);
          y -= tocRowLeading;
        }
        y -= 6;
        placedOnPage += 1;
        tocCursor += 1;
      }

      tocPageSpecs.push({
        ops,
        batesLabel: `TOC-${tocPageNum}`,
        isToc: true
      });
      tocPageNum += 1;
    }

    // 3. Stamp uniform footers on all pages (TOC + Email pages)
    const allPages = [...tocPageSpecs, ...emailPageSpecs];
    const totalPages = allPages.length;
    for (let p = 0; p < totalPages; p += 1) {
      const spec = allPages[p];
      const fy = 30;
      spec.ops.push("0.82 0.85 0.90 RG 0.6 w");
      spec.ops.push(`${marginX} ${(fy + 12).toFixed(2)} m ${(paper.width - marginX).toFixed(2)} ${(fy + 12).toFixed(2)} l S`);
      spec.ops.push("0.40 0.45 0.54 rg");
      spec.ops.push(`BT /F1 8 Tf ${marginX} ${fy} Td (${escapePdfLiteral(`Page ${p + 1} of ${totalPages}  |  Generated 100% locally via ExhibitSeal`)}) Tj ET`);
      const footerStamp = spec.isToc ? `INDEX (${spec.batesLabel})` : `BATES: ${spec.batesLabel}`;
      const stampWidth = measureTextWidth(footerStamp, 9, true);
      spec.ops.push("0.12 0.11 0.29 rg");
      spec.ops.push(`BT /F2 9 Tf ${(paper.width - marginX - stampWidth).toFixed(2)} ${fy} Td (${escapePdfLiteral(footerStamp)}) Tj ET`);
    }

    // 4. Assemble binary PDF 1.4 with exact byte-offset xref table
    const encoder = new TextEncoder();
    const parts = [];
    let byteOffset = 0;

    function pushBytes(u8) {
      parts.push(u8);
      byteOffset += u8.length;
    }

    function pushText(str) {
      pushBytes(encoder.encode(str));
    }

    // PDF 1.4 Header + binary comment marker
    pushText("%PDF-1.4\n");
    pushBytes(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

    const objOffsets = [0]; // index 0 unused (free head)
    const firstPageObjId = 7;
    const pageObjIds = [];
    for (let i = 0; i < totalPages; i += 1) {
      pageObjIds.push(firstPageObjId + i * 2);
    }

    function writeObj(objId, bodyText) {
      objOffsets[objId] = byteOffset;
      pushText(`${objId} 0 obj\n${bodyText}\nendobj\n`);
    }

    writeObj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    writeObj(
      2,
      `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${totalPages} >>`
    );
    writeObj(3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    writeObj(4, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
    writeObj(5, "<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>");

    const nowDate = new Date();
    const pdfDate =
      "D:" +
      nowDate.getUTCFullYear() +
      String(nowDate.getUTCMonth() + 1).padStart(2, "0") +
      String(nowDate.getUTCDate()).padStart(2, "0") +
      String(nowDate.getUTCHours()).padStart(2, "0") +
      String(nowDate.getUTCMinutes()).padStart(2, "0") +
      String(nowDate.getUTCSeconds()).padStart(2, "0") +
      "Z";
    writeObj(
      6,
      `<< /Producer (${escapePdfLiteral("ExhibitSeal by Aurelia Labs - MailVault Legal & Tax Edition")}) /Title (${escapePdfLiteral("Bates Discovery Binder")}) /CreationDate (${pdfDate}) >>`
    );

    for (let i = 0; i < totalPages; i += 1) {
      const pageId = firstPageObjId + i * 2;
      const streamId = pageId + 1;
      const streamContent = allPages[i].ops.join("\n") + "\n";
      const streamBytes = encoder.encode(streamContent);

      writeObj(
        pageId,
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${paper.width} ${paper.height}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${streamId} 0 R >>`
      );

      objOffsets[streamId] = byteOffset;
      pushText(`${streamId} 0 obj\n<< /Length ${streamBytes.length} >>\nstream\n`);
      pushBytes(streamBytes);
      pushText("endstream\nendobj\n");
    }

    const totalObjects = objOffsets.length;
    const xrefOffset = byteOffset;
    pushText(`xref\n0 ${totalObjects}\n`);
    pushText("0000000000 65535 f \n");
    for (let id = 1; id < totalObjects; id += 1) {
      pushText(`${String(objOffsets[id]).padStart(10, "0")} 00000 n \n`);
    }

    pushText(`trailer\n<< /Size ${totalObjects} /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

    const pdfBytes = new Uint8Array(byteOffset);
    let cursor = 0;
    for (const part of parts) {
      pdfBytes.set(part, cursor);
      cursor += part.length;
    }

    return {
      pdfBytes,
      totalPages,
      tocPages: tocPageSpecs.length,
      emailPages: emailPageSpecs.length,
      paperSize: paperKey,
      batesPrefix,
      startNumber,
      emailMeta
    };
  }

  async function buildManifestJson(pdfResult, pdfFilename = "ExhibitSeal_Bates_Binder.pdf") {
    const pdfSha256 = await sha256Hex(pdfResult.pdfBytes);
    const manifest = {
      schema: "exhibitseal.manifest.sha256/v1",
      generator: "ExhibitSeal by Aurelia Labs (MailVault Legal & Tax Edition)",
      generated_at_utc: new Date().toISOString(),
      processing_mode: "100% browser-local (zero server upload)",
      output_pdf: {
        filename: pdfFilename,
        bytes: pdfResult.pdfBytes.length,
        sha256: pdfSha256,
        paper_size: pdfResult.paperSize,
        bates_prefix: pdfResult.batesPrefix,
        bates_start_number: pdfResult.startNumber,
        total_pages: pdfResult.totalPages,
        toc_pages: pdfResult.tocPages,
        email_pages: pdfResult.emailPages
      },
      verification_command: `sha256sum ${pdfFilename}`,
      exhibits: pdfResult.emailMeta.map((item) => ({
        index: item.index,
        bates_range: item.batesRange,
        bates_start: item.batesStart,
        bates_end: item.batesEnd,
        page_count: item.pageCount,
        date_utc: item.dateUtc,
        from: item.from,
        to: item.to,
        cc: item.cc,
        subject: item.subject,
        message_id: item.messageId,
        attachments: item.attachments,
        source_file: item.sourceFile,
        source_message_sha256: item.sourceSha256
      }))
    };

    return {
      manifest,
      pdfSha256,
      jsonString: JSON.stringify(manifest, null, 2)
    };
  }

  function getSampleMboxContent() {
    return [
      "From legal-notice@acme-counsel.example Mon Dec 07 14:22:10 +0000 2026",
      "From: Rachel Lin, Esq. <r.lin@acme-counsel.example>",
      "To: Operations Team <ops@northwind-supply.example>",
      "Cc: General Counsel <legal@northwind-supply.example>",
      "Date: Mon, 07 Dec 2026 14:22:10 +0000",
      "Subject: Notice of Contract Amendment & Exhibit Retention (Ref #NDA-2026-09)",
      "Message-ID: <nda-2026-09-001@acme-counsel.example>",
      "MIME-Version: 1.0",
      "Content-Type: multipart/mixed; boundary=\"BOUNDARY_LEGAL_01\"",
      "",
      "--BOUNDARY_LEGAL_01",
      "Content-Type: text/plain; charset=\"utf-8\"",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "Counsel,",
      "",
      "Please find attached the countersigned NDA Amendment (Section 4.2) confirm=",
      "ing local document preservation requirements for Q4 discovery.",
      "",
      "Key compliance terms:",
      "1. Preserve original From, To, Cc, and UTC timestamps.",
      "2. Stamp sequential Bates numbers across every produced page.",
      "3. Retain SHA-256 verification digest for opposing counsel audit.",
      "",
      "Regards,",
      "Rachel Lin, Partner",
      "--BOUNDARY_LEGAL_01",
      "Content-Type: application/pdf; name=\"Signed_NDA_Amendment_v2.pdf\"",
      "Content-Disposition: attachment; filename=\"Signed_NDA_Amendment_v2.pdf\"",
      "Content-Transfer-Encoding: base64",
      "",
      "JVBERi0xLjQK",
      "--BOUNDARY_LEGAL_01--",
      "",
      "From billing@cloudcompute.example Thu Dec 10 09:05:00 +0000 2026",
      "From: CloudCompute Billing <billing@cloudcompute.example>",
      "To: Finance & Tax <ap@northwind-supply.example>",
      "Date: Thu, 10 Dec 2026 09:05:00 +0000",
      "Subject: Invoice #INV-2026-0418 - December Dedicated Cluster ($1,240.00 USD)",
      "Message-ID: <inv-2026-0418@cloudcompute.example>",
      "MIME-Version: 1.0",
      "Content-Type: multipart/mixed; boundary=\"BOUNDARY_INV_02\"",
      "",
      "--BOUNDARY_INV_02",
      "Content-Type: text/plain; charset=\"utf-8\"",
      "Content-Transfer-Encoding: base64",
      "",
      "SGVsbG8gRmluYW5jZSBUZWFtLAoKWW91ciBEZWNlbWJlciAyMDI2IGludm9pY2UgaXMgcmVhZHkuCgpJbnZvaWNlIE51bWJlcjogI0lOVi0yMDI2LTA0MTgKVG90YWwgQW1vdW50IFBhaWQ6ICQxLDI0MC4wMCBVU0QKU3RhdHVzOiBQYWlkIGluIEZ1bGwKCkF0dGFjaGVkOiBJbnZvaWNlX0lOVi0yMDI2LTA0MTgucGRmCg==",
      "--BOUNDARY_INV_02",
      "Content-Type: application/pdf; name=\"Invoice_INV-2026-0418.pdf\"",
      "Content-Disposition: attachment; filename=\"Invoice_INV-2026-0418.pdf\"",
      "Content-Transfer-Encoding: base64",
      "",
      "JVBERi0xLjQK",
      "--BOUNDARY_INV_02--",
      "",
      "From escrow@pacific-title.example Mon Dec 14 16:45:30 +0000 2026",
      "From: Pacific Title Escrow <escrow@pacific-title.example>",
      "To: Bui Quoc Truc <aurelia.labs.vn@gmail.com>",
      "Date: Mon, 14 Dec 2026 16:45:30 +0000",
      "Subject: =?UTF-8?B?QmnDqm4gbmjhuq1uIHRoYW5oIHRvw6FuIHRow6FuZyAxMiAtIEjhu6NwIMSR4buTbmcgI0VTQy04ODQ=?=",
      "Message-ID: <esc-884-receipt@pacific-title.example>",
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=\"utf-8\"",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "Escrow Receipt Confirmation #ESC-884",
      "Property / Account Reference: Unit 14B Commercial Lease",
      "Payment Received: $2,850.00 USD (Wire Ref: WIRE-20261214-884)",
      "Note: Unicode/Vietnamese subject decoded cleanly via RFC-2047."
    ].join("\n");
  }

  // Browser UI bindings (skipped when running under Node CLI smoke test)
  function initBrowserUi() {
    if (typeof document === "undefined") return;

    const dropzone = document.getElementById("dropzone");
    const fileInput = document.getElementById("file-input");
    const chooseFilesBtn = document.getElementById("choose-files-btn");
    const loadSampleBtn = document.getElementById("load-sample-btn");
    const batesPrefixInput = document.getElementById("bates-prefix");
    const batesStartInput = document.getElementById("bates-start");
    const paperSizeSelect = document.getElementById("paper-size");
    const rebuildBtn = document.getElementById("rebuild-btn");
    const statusBar = document.getElementById("status-bar");
    const resultsPanel = document.getElementById("results-panel");
    const previewBody = document.getElementById("preview-tbody");
    const downloadPdfBtn = document.getElementById("download-pdf-btn");
    const downloadManifestBtn = document.getElementById("download-manifest-btn");
    const statEmails = document.getElementById("stat-emails");
    const statPages = document.getElementById("stat-pages");
    const statBatesRange = document.getElementById("stat-bates-range");
    const statPdfSha = document.getElementById("stat-pdf-sha");

    if (!dropzone || !fileInput || !previewBody) return;

    let currentRawFiles = [];
    let currentPdfResult = null;
    let currentManifestBundle = null;

    function setStatus(message, type) {
      statusBar.textContent = message;
      statusBar.className = "status-bar";
      if (type === "success") statusBar.classList.add("status-success");
      if (type === "error") statusBar.classList.add("status-error");
    }

    function clearElement(el) {
      while (el.firstChild) {
        el.removeChild(el.firstChild);
      }
    }

    function renderPreviewTable(emailMeta) {
      clearElement(previewBody);
      for (const row of emailMeta) {
        const tr = document.createElement("tr");

        const tdIndex = document.createElement("td");
        tdIndex.textContent = String(row.index);
        tr.appendChild(tdIndex);

        const tdBates = document.createElement("td");
        const badge = document.createElement("span");
        badge.className = "bates-pill-light";
        badge.textContent = row.batesRange;
        tdBates.appendChild(badge);
        tr.appendChild(tdBates);

        const tdDate = document.createElement("td");
        tdDate.className = "mono-cell";
        tdDate.textContent = row.dateUtc || "(Unknown)";
        tr.appendChild(tdDate);

        const tdFrom = document.createElement("td");
        tdFrom.textContent = row.from;
        tr.appendChild(tdFrom);

        const tdSubject = document.createElement("td");
        tdSubject.textContent = row.subject;
        if (row.attachments && row.attachments.length > 0) {
          const attNote = document.createElement("div");
          attNote.style.fontSize = "12px";
          attNote.style.color = "#475569";
          attNote.style.marginTop = "4px";
          attNote.textContent = `Attachments: ${row.attachments.join(", ")}`;
          tdSubject.appendChild(attNote);
        }
        tr.appendChild(tdSubject);

        const tdSha = document.createElement("td");
        tdSha.className = "mono-cell";
        tdSha.textContent = row.sourceSha256 ? `${row.sourceSha256.slice(0, 16)}...` : "";
        tdSha.title = row.sourceSha256 || "";
        tr.appendChild(tdSha);

        previewBody.appendChild(tr);
      }
    }

    async function processCurrentFiles() {
      if (currentRawFiles.length === 0) {
        setStatus("Drop one or more .eml or Google Takeout .mbox files above, or click 'Load Sample Legal & Invoice Emails'.", "info");
        return;
      }

      try {
        setStatus("Parsing emails, generating Bates PDF & computing SHA-256 manifest locally...", "info");
        const messages = await parseEmailFiles(currentRawFiles);
        if (messages.length === 0) {
          setStatus("No valid RFC-5322 emails were found inside the selected file(s).", "error");
          resultsPanel.classList.add("is-hidden");
          return;
        }

        const batesPrefix = (batesPrefixInput.value || "EXHIBIT-").trim() || "EXHIBIT-";
        const startNumber = Math.max(1, Number.parseInt(batesStartInput.value || "1", 10) || 1);
        const paperSize = paperSizeSelect.value || "A4";
        const cleanPrefix = batesPrefix.replace(/[^A-Za-z0-9_-]/g, "").replace(/[-_]+$/g, "") || "EXHIBIT";
        const pdfFilename = `ExhibitSeal_${cleanPrefix}_Binder.pdf`;

        currentPdfResult = buildBatesPdf(messages, {
          batesPrefix,
          startNumber,
          paperSize
        });
        currentManifestBundle = await buildManifestJson(currentPdfResult, pdfFilename);

        const firstBates = currentPdfResult.emailMeta[0].batesStart;
        const lastBates = currentPdfResult.emailMeta[currentPdfResult.emailMeta.length - 1].batesEnd;

        statEmails.textContent = String(messages.length);
        statPages.textContent = `${currentPdfResult.totalPages} (${currentPdfResult.tocPages} TOC)`;
        statBatesRange.textContent = firstBates === lastBates ? firstBates : `${firstBates} -> ${lastBates}`;
        statPdfSha.textContent = `${currentManifestBundle.pdfSha256.slice(0, 14)}...`;
        statPdfSha.title = currentManifestBundle.pdfSha256;

        renderPreviewTable(currentPdfResult.emailMeta);
        resultsPanel.classList.remove("is-hidden");
        downloadPdfBtn.disabled = false;
        downloadManifestBtn.disabled = false;
        rebuildBtn.disabled = false;

        setStatus(
          `Ready! Parsed ${messages.length} email(s) into a ${currentPdfResult.totalPages}-page searchable Bates PDF (${statBatesRange.textContent}) completely inside your browser.`,
          "success"
        );
      } catch (err) {
        setStatus(`Conversion error: ${err && err.message ? err.message : String(err)}`, "error");
      }
    }

    async function handleFileList(fileList) {
      const files = Array.from(fileList || []);
      if (files.length === 0) return;
      const loaded = [];
      for (const file of files) {
        const text = await file.text();
        loaded.push({ name: file.name, text });
      }
      currentRawFiles = loaded;
      await processCurrentFiles();
    }

    function triggerDownload(blob, filename) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    chooseFilesBtn.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", (e) => {
      handleFileList(e.target.files);
    });

    loadSampleBtn.addEventListener("click", async () => {
      currentRawFiles = [
        {
          name: "sample_legal_and_invoice_batch.mbox",
          text: getSampleMboxContent()
        }
      ];
      await processCurrentFiles();
    });

    rebuildBtn.addEventListener("click", () => {
      processCurrentFiles();
    });

    dropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropzone.classList.add("is-dragover");
    });

    dropzone.addEventListener("dragleave", () => {
      dropzone.classList.remove("is-dragover");
    });

    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("is-dragover");
      if (e.dataTransfer && e.dataTransfer.files) {
        handleFileList(e.dataTransfer.files);
      }
    });

    downloadPdfBtn.addEventListener("click", () => {
      if (!currentPdfResult || !currentManifestBundle) return;
      const blob = new Blob([currentPdfResult.pdfBytes], { type: "application/pdf" });
      triggerDownload(blob, currentManifestBundle.manifest.output_pdf.filename);
    });

    downloadManifestBtn.addEventListener("click", () => {
      if (!currentManifestBundle) return;
      const blob = new Blob([currentManifestBundle.jsonString], { type: "application/json" });
      triggerDownload(blob, "manifest_sha256.json");
    });
  }

  const api = {
    PAPER_SIZES,
    transliterateToPdfAscii,
    decodeRfc2047,
    decodeHtmlToPlainText,
    splitMboxOrEml,
    parseSingleEmailMessage,
    parseEmailFiles,
    formatBatesNumber,
    buildBatesPdf,
    buildManifestJson,
    getSampleMboxContent
  };

  root.__ExhibitSealMboxTool = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", initBrowserUi);
    } else {
      initBrowserUi();
    }
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
