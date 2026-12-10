// Helpers to normalise OPS JSON (which is a mechanical XML->JSON mapping) into compact objects.

export const arr = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
export const txt = (x) => {
  if (x == null) return undefined;
  if (typeof x === "string" || typeof x === "number") return String(x);
  if (Array.isArray(x)) return x.map(txt).filter(Boolean).join(" ");
  if (typeof x === "object" && "$" in x) return String(x.$);
  return undefined;
};

// Depth-first search for the first value under a key (keys may carry namespace prefixes).
export function find(obj, key) {
  if (!obj || typeof obj !== "object") return undefined;
  if (Array.isArray(obj)) {
    for (const v of obj) {
      const r = find(v, key);
      if (r !== undefined) return r;
    }
    return undefined;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === key || k.endsWith(":" + key)) return v;
  }
  for (const v of Object.values(obj)) {
    const r = find(v, key);
    if (r !== undefined) return r;
  }
  return undefined;
}

// Collect every text node ("$") under a subtree, in document order.
export function collectText(node, out = []) {
  if (node == null) return out;
  if (typeof node === "string") {
    out.push(node);
    return out;
  }
  if (Array.isArray(node)) {
    node.forEach((n) => collectText(n, out));
    return out;
  }
  if (typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === "$") out.push(String(v));
      else if (!k.startsWith("@")) collectText(v, out);
    }
  }
  return out;
}

const fmtDate = (d) => (d && /^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : d);

function docIds(ref) {
  const out = {};
  for (const d of arr(ref?.["document-id"])) {
    const type = d["@document-id-type"];
    out[type] = {
      country: txt(d.country),
      number: txt(d["doc-number"]),
      kind: txt(d.kind),
      date: fmtDate(txt(d.date)),
    };
  }
  return out;
}

function docdbString(id) {
  if (!id) return undefined;
  return [id.country, id.number, id.kind].filter(Boolean).join("");
}

function pickLang(items, prefer = ["en", "ko", "ja", "de", "fr"]) {
  const list = arr(items);
  for (const l of prefer) {
    const hit = list.find((i) => (i?.["@lang"] || "").toLowerCase() === l);
    if (hit) return hit;
  }
  return list[0];
}

function names(parties, kind) {
  // kind: "applicant" | "inventor". Prefer epodoc format names (normalised), fall back to original.
  const group = parties?.[kind + "s"]?.[kind];
  const list = arr(group);
  const pref = list.filter((p) => p["@data-format"] === "epodoc");
  const use = pref.length ? pref : list;
  return [...new Set(use.map((p) => txt(p[`${kind}-name`]?.name)).filter(Boolean))];
}

function cpcCodes(bd) {
  const list = arr(bd?.["patent-classifications"]?.["patent-classification"]);
  return [
    ...new Set(
      list
        .filter((c) => /CPC/i.test(c["classification-scheme"]?.["@scheme"] || ""))
        .map((c) => `${txt(c.section) || ""}${txt(c.class) || ""}${txt(c.subclass) || ""}${txt(c["main-group"]) || ""}/${txt(c.subgroup) || ""}`)
        .filter((s) => s.length > 2)
    ),
  ];
}

function ipcCodes(bd) {
  return [
    ...new Set(
      arr(bd?.["classifications-ipcr"]?.["classification-ipcr"])
        .map((c) => {
          // OPS text is fixed-width, e.g. "A61B   5/    02            A I" or "H01M  50/409  20210101AFI...".
          const t = (txt(c.text) || "").trim();
          const m = t.match(/^([A-H]\d{2}[A-Z])\s*(\d+)\s*\/\s*(\d+)/);
          return m ? `${m[1]} ${m[2]}/${m[3]}` : t.split(/\s+/)[0];
        })
        .filter(Boolean)
    ),
  ];
}

export function normaliseExchangeDocument(doc, { abstractMaxChars = 1500 } = {}) {
  const bd = doc["bibliographic-data"] || {};
  const pub = docIds(bd["publication-reference"]);
  const app = docIds(bd["application-reference"]);
  const title = pickLang(bd["invention-title"]);
  const abs = pickLang(doc.abstract);
  let abstract = abs ? collectText(abs).join(" ").replace(/\s+/g, " ").trim() : undefined;
  if (abstract && abstract.length > abstractMaxChars) abstract = abstract.slice(0, abstractMaxChars) + "…";
  const priorities = arr(bd["priority-claims"]?.["priority-claim"]).map((p) => {
    const ids = docIds(p);
    const id = ids.epodoc || ids.original || ids.docdb;
    return id ? { number: docdbString(id), date: id.date } : undefined;
  }).filter(Boolean);
  const cited = arr(bd["references-cited"]?.citation)
    .map((c) => {
      const ids = docIds(c.patcit);
      const id = ids.docdb || ids.epodoc;
      if (id) return { number: docdbString(id), category: txt(c.category), citedBy: c["@cited-phase"] };
      if (c.nplcit) return { npl: txt(c.nplcit.text), category: txt(c.category), citedBy: c["@cited-phase"] };
      return undefined;
    })
    .filter(Boolean);
  return {
    publication: `${doc["@country"] || ""}${doc["@doc-number"] || ""}${doc["@kind"] || ""}`,
    familyId: doc["@family-id"],
    publicationDate: pub.docdb?.date || pub.epodoc?.date,
    epodoc: pub.epodoc ? `${pub.epodoc.country || ""}${pub.epodoc.number || ""}` : undefined,
    application: docdbString(app.docdb || app.epodoc),
    applicationDate: (app.docdb || app.epodoc)?.date,
    priorities,
    title: title ? txt(title) : undefined,
    titleLang: title?.["@lang"],
    applicants: names(bd.parties, "applicant"),
    inventors: names(bd.parties, "inventor"),
    ipc: ipcCodes(bd),
    cpc: cpcCodes(bd),
    abstract,
    abstractLang: abs?.["@lang"],
    citations: cited.length ? cited : undefined,
    link: espacenetLink(doc),
  };
}

export function espacenetLink(doc) {
  const id = `${doc["@country"] || ""}${doc["@doc-number"] || ""}${doc["@kind"] || ""}`;
  return id ? `https://worldwide.espacenet.com/patent/search?q=pn%3D${encodeURIComponent(id)}` : undefined;
}

// Collect every value under a key anywhere in the tree (not descending into matches).
export function findAll(obj, key, out = []) {
  if (!obj || typeof obj !== "object") return out;
  if (Array.isArray(obj)) {
    obj.forEach((v) => findAll(v, key, out));
    return out;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === key || k.endsWith(":" + key)) out.push(...arr(v));
    else findAll(v, key, out);
  }
  return out;
}

export function exchangeDocuments(json) {
  return findAll(json, "exchange-document");
}

export function searchSummary(json) {
  const bs = find(json, "biblio-search") || {};
  const range = find(bs, "range") || {};
  const refs = arr(find(bs, "publication-reference")).map((r) => {
    const ids = docIds(r);
    const id = ids.docdb || ids.epodoc;
    return { publication: docdbString(id), familyId: r["@family-id"] };
  });
  return {
    total: Number(bs["@total-result-count"] || 0),
    query: txt(find(bs, "query")),
    range: range["@begin"] ? `${range["@begin"]}-${range["@end"]}` : undefined,
    refs,
  };
}

export function familySummary(json) {
  const fam = find(json, "patent-family") || {};
  const members = arr(fam["ops:family-member"] || find(fam, "family-member")).map((m) => {
    const pubs = arr(m["publication-reference"]).map((r) => docIds(r));
    const pubList = pubs.map((p) => ({ number: docdbString(p.docdb || p.epodoc), date: (p.docdb || p.epodoc)?.date }));
    const app = docIds(m["application-reference"]);
    const ex = m["exchange-document"];
    const bib = ex ? normaliseExchangeDocument(arr(ex)[0], { abstractMaxChars: 300 }) : undefined;
    return {
      publications: pubList,
      application: docdbString(app.docdb || app.epodoc),
      applicationDate: (app.docdb || app.epodoc)?.date,
      title: bib?.title,
      applicants: bib?.applicants,
    };
  });
  return {
    familyId: arr(fam["ops:family-member"] || find(fam, "family-member"))[0]?.["@family-id"],
    total: Number(fam["@total-result-count"] || members.length),
    legalDataIncluded: fam["@legal"] === "true" || undefined,
    members,
  };
}
