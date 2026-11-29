// In-app Almanac (Europeciv brief b): every source the map uses, with its vintage, licence and required credit line,
// plus the method notes, all taken from SOURCES.md by pipeline/credits.py (meta.json `credits` + `almanac`).
// Nothing here is written by hand in the app: when SOURCES.md changes, the Almanac follows.

export interface Credit { n: string; layer: string; publisher: string; dataset: string; download?: string; licence: string; credit: string; status: string }
export interface AlmanacData { licences: { key: string; text: string; url: string }[]; notes: { title: string; level: number; md: string }[] }

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Inline Markdown on raw text: `code`, **bold**, [text](url) and bare https:// links. Every piece is escaped on its own,
 *  and trailing punctuation after a bare URL stays text (it is not part of the link). */
export function inline(raw: string): string {
  const re = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>"'`)\]]+)/g;
  let out = "", last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    out += esc(raw.slice(last, m.index));
    if (m[1] !== undefined) out += `<code>${esc(m[1])}</code>`;
    else if (m[2] !== undefined) out += `<b>${inline(m[2])}</b>`;
    else if (m[3] !== undefined) out += /^https?:\/\//.test(m[4]) ? `<a href="${esc(m[4])}" target="_blank" rel="noopener">${esc(m[3])}</a>` : `<span class="ref">${esc(m[3])}</span>`;
    else {
      const tail = /[.,;:!?]+$/.exec(m[5])?.[0] ?? "";
      const url = tail ? m[5].slice(0, -tail.length) : m[5];
      out += `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a>${esc(tail)}`;
    }
    last = re.lastIndex;
  }
  return out + esc(raw.slice(last));
}

/** Minimal Markdown for SOURCES.md sections: paragraphs, nested "- " / "1. " lists, pipe tables. */
export function markdown(md: string): string {
  const lines = md.split("\n");
  let out = "", i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    if (l.trim().startsWith("|")) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        const cells = lines[i].trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
        if (!cells.every((c) => /^:?-+:?$/.test(c))) rows.push(cells);
        i++;
      }
      out += `<div class="alm-table"><table><thead><tr>${rows[0].map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${rows.slice(1).map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
      continue;
    }
    if (/^\s*(-|\d+\.)\s/.test(l)) {
      // a list; deeper indentation opens nested lists
      const stack: { indent: number; tag: string }[] = [];
      while (i < lines.length && (/^\s*(-|\d+\.)\s/.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && stack.length))) {
        const cur = lines[i];
        const m = /^(\s*)(-|\d+\.)\s+(.*)$/.exec(cur);
        if (!m) { out += " " + inline(cur.trim()); i++; continue; } // continuation of the previous item
        const indent = m[1].length, tag = m[2] === "-" ? "ul" : "ol";
        while (stack.length && indent < stack[stack.length - 1].indent) { out += `</li></${stack.pop()!.tag}>`; }
        // a numbered list keeps its numbers (a list that continues after a paragraph starts at its own number)
        if (!stack.length || indent > stack[stack.length - 1].indent) { out += tag === "ol" && m[2] !== "1." ? `<ol start="${parseInt(m[2], 10)}">` : `<${tag}>`; stack.push({ indent, tag }); }
        else out += "</li>";
        out += `<li>${inline(m[3])}`;
        i++;
      }
      while (stack.length) out += `</li></${stack.pop()!.tag}>`;
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !lines[i].trim().startsWith("|") && !/^\s*(-|\d+\.)\s/.test(lines[i])) { para.push(lines[i].trim()); i++; }
    out += `<p>${inline(para.join(" "))}</p>`;
  }
  return out;
}

export interface AlmanacText {
  title: string; intro: string; built: string; filter: string; sources: string; licences: string; notes: string;
  dataset: string; download: string; licence: string; credit: string; status: string; all: string; focus: string; footer: string; none: string;
}

/** The Almanac as HTML; `focus` source numbers are highlighted (opened from a card or a legend). */
export function renderAlmanac(credits: Credit[], data: AlmanacData | undefined, tx: AlmanacText, focus: string[] = []): string {
  const lic = new Map((data?.licences ?? []).map((l) => [l.key, l]));
  // the licence key named in a source's cell: exact, else the longest key that appears as a whole word
  // ("terms_by_ask" must not match "terms_by"); anything else is shown as written, with its links
  const licLink = (k: string) => {
    const word = (key: string) => new RegExp(`(^|[^\\w])${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`).test(k);
    const hit = lic.get(k) ?? [...lic.values()].filter((l) => word(l.key)).sort((a, b) => b.key.length - a.key.length)[0];
    return hit?.url ? `<a href="${esc(hit.url)}" target="_blank" rel="noopener">${esc(k)}</a>` : inline(k);
  };
  const src = credits.map((c) => `<article class="alm-src${/dropped/i.test(c.status) ? " dropped" : ""}${focus.includes(c.n) ? " focus" : ""}" id="src-${esc(c.n)}" data-text="${esc(`${c.n} ${c.layer} ${c.publisher} ${c.dataset} ${c.download ?? ""} ${c.licence} ${c.status} ${c.credit}`.toLowerCase())}">
    <header><span class="alm-n">#${esc(c.n)}</span><b>${esc(c.layer)}</b><span class="alm-pub">${esc(c.publisher)}</span></header>
    <p class="alm-credit">${inline(c.credit)}</p>
    <dl><dt>${tx.dataset}</dt><dd>${inline(c.dataset)}</dd>${c.download ? `<dt>${tx.download}</dt><dd>${inline(c.download)}</dd>` : ""}<dt>${tx.licence}</dt><dd>${licLink(c.licence)}</dd><dt>${tx.status}</dt><dd>${inline(c.status)}</dd></dl>
  </article>`).join("");
  // method notes keep their structure: a level-2 section without its own text is a group title for the level-3 ones
  const notes = (data?.notes ?? []).map((n) => (n.md.trim()
    ? `<details class="alm-note${n.level > 2 ? " sub" : ""}"><summary>${inline(n.title)}</summary>${markdown(n.md)}</details>`
    : `<h4 class="alm-group">${inline(n.title)}</h4>`)).join("");
  const lics = (data?.licences ?? []).map((l) => `<li><b>${esc(l.key)}</b>: ${inline(l.text)}</li>`).join("");
  return `<h2 id="alm-title">${tx.title}</h2><p class="alm-lead">${tx.intro}</p><p class="small">${tx.built}</p>
    ${focus.length ? `<p class="alm-focus">${tx.focus} <button type="button" id="alm-all">${tx.all}</button></p>` : ""}
    <input id="alm-filter" type="search" placeholder="${tx.filter}" aria-label="${tx.filter}" autocomplete="off">
    <h3>${tx.sources}</h3><div class="alm-list">${src}</div><p class="alm-none" hidden>${tx.none}</p>
    <h3>${tx.licences}</h3><ul class="alm-lic">${lics}</ul>
    <h3>${tx.notes}</h3>${notes}
    <p class="small">${tx.footer}</p>`;
}
