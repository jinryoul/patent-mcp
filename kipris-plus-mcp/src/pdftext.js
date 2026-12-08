// PDF → text for Korean patent gazettes, using unpdf (serverless PDF.js build, runs on Workers and Node).
// Korean predefined CMaps are bundled (src/cmaps-ko.js) so PDFs with non-embedded CID fonts still decode
// without any network access. Other CMaps are fetched from PDF_CMAP_URL when it is set.
import { extractText, getDocumentProxy } from "unpdf";
import { KOREAN_CMAPS } from "./cmaps-ko.js";

function b64ToBytes(b64) {
  if (typeof atob === "function") {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(b64, "base64"));
}

function makeBinaryDataFactory(remoteCmapUrl) {
  return class KoreanBinaryDataFactory {
    constructor() {}
    async fetch({ kind, filename }) {
      if (kind === "cMapUrl") {
        const name = String(filename).replace(/\.bcmap$/, "");
        if (KOREAN_CMAPS[name]) return b64ToBytes(KOREAN_CMAPS[name]);
        if (remoteCmapUrl) {
          const res = await fetch(`${remoteCmapUrl.replace(/\/?$/, "/")}${name}.bcmap`);
          if (res.ok) return new Uint8Array(await res.arrayBuffer());
        }
        throw new Error(`CMap ${name} 없음`);
      }
      throw new Error(`${kind} 데이터는 이 서버에 없습니다`);
    }
  };
}

// Returns { pages, text, pageTexts }.
export async function pdfToText(bytes, { cmapUrl } = {}) {
  const pdf = await getDocumentProxy(bytes, {
    BinaryDataFactory: makeBinaryDataFactory(cmapUrl),
    cMapPacked: true,
    useSystemFonts: false,
    disableFontFace: true,
    isEvalSupported: false,
    verbosity: 0,
  });
  try {
    const { totalPages, text } = await extractText(pdf, { mergePages: false });
    const pageTexts = text.map(cleanPage);
    return { pages: totalPages, pageTexts, text: pageTexts.join("\n") };
  } finally {
    try {
      await pdf.destroy();
    } catch {}
  }
}

// Drop running headers/footers such as "공개특허 10-2023-0012345" and "- 3 -".
function cleanPage(t) {
  return String(t || "")
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .filter((l) => !/^\s*(공개특허|등록특허|공개실용신안|등록실용신안)\s*\d{2}-\d{4}-\d{7}\s*$/.test(l))
    .filter((l) => !/^\s*-\s*\d+\s*-\s*$/.test(l))
    .join("\n");
}

// Regex that tolerates the letter-spacing used in gazette headings ("기 술 분 야").
const spaced = (word) => word.split("").map((c) => (c === " " ? "\\s*" : c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("\\s*");
const heading = (words) => new RegExp(`(?:^|\\n)\\s*(?:\\(\\d+\\)\\s*)?[【\\[]?\\s*(?:${words.map(spaced).join("|")})\\s*[】\\]]?\\s*(?=\\n)`, "g");

const CLAIMS_HEAD = heading(["특허청구의범위", "특허청구범위", "청구범위", "실용신안등록청구의범위", "실용신안등록청구범위"]);
const DESC_HEAD = heading(["발명의상세한설명", "고안의상세한설명", "발명의설명", "고안의설명"]);
const ABSTRACT_HEAD = heading(["요약서", "요약"]);
const DRAWINGS_HEAD = heading(["도면", "도면1", "도1"]);
const OTHER_HEAD = heading(["명세서", "대표도"]);

function positions(re, text) {
  re.lastIndex = 0;
  return [...text.matchAll(re)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
}

// Split extracted gazette text into abstract / claims / description.
export function splitSections(text) {
  const claimsHeads = positions(CLAIMS_HEAD, text).filter((p) => /청구항\s*1\b|청구항\s*1\s*[.】\]]|\[?청구항\s*1/.test(text.slice(p.end, p.end + 300)));
  const descHeads = positions(DESC_HEAD, text);
  const absHeads = positions(ABSTRACT_HEAD, text);
  const drawHeads = positions(DRAWINGS_HEAD, text);
  const otherHeads = positions(OTHER_HEAD, text);
  const claimsAt = claimsHeads[0];
  const descAt = descHeads.find((p) => !claimsAt || p.start !== claimsAt.start);
  const bounds = [claimsAt, descAt, ...absHeads, ...drawHeads, ...otherHeads].filter(Boolean).map((p) => p.start).sort((a, b) => a - b);
  const until = (start) => bounds.find((b) => b > start) ?? text.length;

  const out = {};
  if (claimsAt) out.claims = text.slice(claimsAt.end, until(claimsAt.start)).trim();
  if (descAt) out.description = text.slice(descAt.end, until(descAt.start)).trim();
  // Front-page abstract "(57) 요 약" comes before the claims/description in KR gazettes.
  const firstBody = Math.min(claimsAt?.start ?? Infinity, descAt?.start ?? Infinity);
  const abs = absHeads.find((p) => p.start < firstBody) || absHeads.find((p) => p.start > firstBody);
  if (abs) out.abstract = text.slice(abs.end, until(abs.start)).trim().slice(0, 4000);
  return out;
}

// Split a claims block into numbered claims and flag independent ones (no "제n항" reference).
export function splitClaims(claimsText) {
  if (!claimsText) return [];
  const re = /(?:^|\n)\s*[【\[]?\s*청구항\s*(\d+)\s*[】\]]?\s*\.?/g;
  const marks = [...claimsText.matchAll(re)];
  return marks.map((m, i) => {
    const body = claimsText.slice(m.index + m[0].length, i + 1 < marks.length ? marks[i + 1].index : claimsText.length).trim();
    return { number: Number(m[1]), independent: !/제\s*\d+\s*항|청구항\s*\d+\s*(에|항|중)/.test(body.slice(0, 200)), text: body };
  });
}
