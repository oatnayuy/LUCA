type Counts = { characters: number; lines: number };

const label = /字符(?:总数|数量|数)|字数|行数|\b(?:char(?:acter)?s?|lines?)(?:[\s-]*count)?\b/i;
const field = new RegExp("^(" + label.source + ")$", "i");
const assignment = new RegExp("(" + label.source + ")" +
  String.raw`["']?\s*(?:[:=]|(?:为|是|共有?|有|达|约为?|is|are)\s*[:=]?)\s*["']?([\d〇零一二两三四五六七八九十百千万]+)`, "giu");
const quantity = /(?<!\d)(\d+)\s*(char(?:acter)?s?\b|lines?\b|(?:个\s*)?(?:字符(?!数)|字(?!符|节|数))|行(?!业|动|程|数))/giu;

function key(name: string) {
  return /行|^line/i.test(name) ? "lines" : "characters";
}

// Before rendering, the model owns only the review. After rendering (or in legacy
// jobs), any explicit measurement must agree with the validated tool result.
export function validMeasurementReport(report: string, expected?: Counts): boolean {
  function prose(text: string, standalone = false) {
    const plain = text.normalize("NFKC").replace(/[*_`]/g, "")
      .replace(/第\s*\d+\s*(?=行|(?:个\s*)?字)/gu, "第");
    if (standalone && /^\d+$/.test(plain)) return Number(plain) === expected?.characters || Number(plain) === expected?.lines;
    for (const [, name, value] of plain.matchAll(assignment)) {
      if (Number(value) !== expected?.[key(name)]) return false;
    }
    for (const [, value, unit] of plain.matchAll(quantity)) {
      if (Number(value) !== expected?.[key(unit)]) return false;
    }
    // For written Chinese numerals, require a total: “有一个字写错” can be an ordinary review comment.
    return !/(?:^|共[有计]?|合计|总计|(?:全|正)文有)\s*[〇零一二两三四五六七八九十百千万]+\s*(?:(?:个\s*)?字(?!节)|行(?!业|动|程))/u.test(plain);
  }

  // Decode JSON before checking aliases, escaped text and nested findings.
  function check(value: unknown): boolean {
    if (typeof value === "string") return prose(value);
    if (!value || typeof value !== "object") return true;
    if (Array.isArray(value)) return value.every(check);
    return Object.entries(value).every(([name, item]) => {
      const normalized = name.normalize("NFKC").replaceAll("_", "").trim();
      if (!field.test(normalized)) return prose(name) && check(item);
      return !!expected && (typeof item === "number" || (typeof item === "string" && /^\d+$/.test(item))) &&
        Number(item) === expected[key(normalized)];
    });
  }
  if (/^\s*[\[{]/.test(report)) {
    let parsed: unknown;
    try { parsed = JSON.parse(report); } catch { return prose(report, true); }
    return check(parsed);
  }
  return prose(report, true);
}
