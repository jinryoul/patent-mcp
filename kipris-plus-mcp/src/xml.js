// Tiny tolerant XML parser for KIPRIS Plus responses (no dependencies).
// Produces nodes: { name, attrs, children: [node], text }. Namespaces prefixes are kept in name.

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decodeEntities(s) {
  if (!s || s.indexOf("&") < 0) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    return ENTITIES[e] ?? m;
  });
}

export function parseXml(src) {
  const root = { name: "#root", attrs: {}, children: [], text: "" };
  const stack = [root];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const lt = src.indexOf("<", i);
    const top = stack[stack.length - 1];
    if (lt < 0) {
      top.text += decodeEntities(src.slice(i));
      break;
    }
    if (lt > i) top.text += decodeEntities(src.slice(i, lt));
    if (src.startsWith("<!--", lt)) {
      const e = src.indexOf("-->", lt + 4);
      i = e < 0 ? n : e + 3;
    } else if (src.startsWith("<![CDATA[", lt)) {
      const e = src.indexOf("]]>", lt + 9);
      top.text += src.slice(lt + 9, e < 0 ? n : e);
      i = e < 0 ? n : e + 3;
    } else if (src[lt + 1] === "?" || src[lt + 1] === "!") {
      const e = src.indexOf(">", lt);
      i = e < 0 ? n : e + 1;
    } else if (src[lt + 1] === "/") {
      const e = src.indexOf(">", lt);
      const name = src.slice(lt + 2, e).trim();
      // Pop to the matching element (tolerates unclosed tags).
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) {
          stack.length = k;
          break;
        }
      }
      i = e < 0 ? n : e + 1;
    } else {
      // Find tag end, respecting quoted attribute values.
      let j = lt + 1;
      let q = null;
      while (j < n) {
        const c = src[j];
        if (q) {
          if (c === q) q = null;
        } else if (c === '"' || c === "'") q = c;
        else if (c === ">") break;
        j++;
      }
      let body = src.slice(lt + 1, j);
      const selfClose = body.endsWith("/");
      if (selfClose) body = body.slice(0, -1);
      const m = body.match(/^([^\s/>]+)/);
      const node = { name: m ? m[1] : "", attrs: {}, children: [], text: "" };
      for (const a of body.slice(m ? m[1].length : 0).matchAll(/([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
        node.attrs[a[1]] = decodeEntities(a[3] ?? a[4] ?? "");
      }
      top.children.push(node);
      if (!selfClose) stack.push(node);
      i = j + 1;
    }
  }
  return root;
}

const local = (name) => {
  const k = name.indexOf(":");
  return (k >= 0 ? name.slice(k + 1) : name).toLowerCase();
};

// Depth-first search for elements whose local name matches (case-insensitive).
export function findAll(node, name, out = []) {
  if (!node) return out;
  const want = name.toLowerCase();
  for (const c of node.children) {
    if (local(c.name) === want) out.push(c);
    findAll(c, name, out);
  }
  return out;
}

export function findFirst(node, name) {
  if (!node) return null;
  const want = name.toLowerCase();
  for (const c of node.children) {
    if (local(c.name) === want) return c;
    const d = findFirst(c, name);
    if (d) return d;
  }
  return null;
}

export const textOf = (node) => {
  if (!node) return "";
  if (!node.children.length) return node.text.trim();
  return (node.text + node.children.map(textOf).join("")).trim();
};

// Flatten a "record" element (one level of leaf children) into a plain object.
// Children with their own children are flattened as arrays of records under their name.
export function toRecord(node) {
  const out = {};
  for (const c of node.children) {
    const key = local(c.name) === c.name.toLowerCase() ? c.name.replace(/^.*:/, "") : c.name;
    const val = c.children.length ? toRecord(c) : c.text.trim();
    if (key in out) {
      if (!Array.isArray(out[key])) out[key] = [out[key]];
      out[key].push(val);
    } else out[key] = val;
  }
  return out;
}

// Get the trimmed text of a direct-or-nested child by name.
export const childText = (node, name) => textOf(findFirst(node, name));
