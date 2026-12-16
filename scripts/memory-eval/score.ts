import { projects, history } from "./history";
import type { Probe } from "./probes";
import type { Unit, Folder } from "./service";

export function evidence(probe: Probe, rows: string[]) {
  const ranks = probe.checks.map(([, ...patterns]) => rows.findIndex(text => patterns.every(p => p.test(text))) + 1);
  const complete = ranks.every(Boolean) ? Math.max(...ranks) : 0;
  const stale = probe.stale ? rows.findIndex(text => probe.stale!.test(text)) + 1 : 0;
  return { ranks, complete, stale };
}

const turnNo = (row: Unit) => Number(row.document_id?.match(/^turn-(\d+)$/)?.[1]);
export function extracted(probe: Probe, units: Unit[]) {
  return probe.checks.map(([n, ...patterns]) => units.find(row =>
    turnNo(row) === n && row.fact_type !== "observation" && patterns.every(p => p.test(row.text)))?.text ?? "");
}

function topics(folder: Folder): Folder["files"] {
  return [...folder.files.filter(f => f.kind === "topic"), ...folder.folders.flatMap(topics)];
}

export function classify(tree: Folder, units: Unit[]) {
  const byId = new Map(units.map(row => [row.id, row]));
  const turns = history();
  const columns = projects.map(() => [] as number[]);
  const files = topics(tree).map(file => {
    const counts = projects.map(() => 0);
    let mixed = 0, unknown = 0;
    for (const item of file.observations) {
      // Use source lineage, never ask a model to guess the project's name from the generated topic title.
      const sources = byId.get(item.id)?.source_memory_ids ?? [];
      const labels = sources.map(id => {
        const unit = byId.get(id);
        return unit && turns[turnNo(unit) - 1]?.labels;
      });
      if (!labels.length || labels.some(x => !x?.length)) { unknown++; continue; }
      const categories = new Set(labels.flat());
      if (categories.size !== 1) { mixed++; continue; }
      counts[labels[0]![0]]++;
    }
    counts.forEach((n, i) => columns[i].push(n));
    return { title: file.title, path: file.path, counts, mixed, unknown };
  });
  const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
  const scored = sum(columns.map(sum));
  const together = sum(columns.map(ns => Math.max(0, ...ns)));
  const pure = sum(files.map(f => Math.max(...f.counts)));
  const perProject = columns.map((ns, i) => ({
    name: projects[i][0], total: sum(ns), buckets: ns.filter(Boolean).length,
    largest: Math.max(0, ...ns), primary: files[ns.indexOf(Math.max(...ns))]?.title,
  }));
  return { scored, pure, together, perProject, files, mixed: sum(files.map(f => f.mixed)), unknown: sum(files.map(f => f.unknown)) };
}
