import { choose, letter } from "./answer";
import type { Services } from "./answer";
import { probes } from "./probes";
import { evidence } from "./score";
import type { Trial } from "./service";

const settings = [
  { name: "低搜索量，900 tokens，原配置", options: { budget: "low", max_tokens: 900 } },
  { name: "高搜索量，900 tokens", options: { budget: "high", max_tokens: 900 } },
  { name: "低搜索量，4096 tokens", options: { budget: "low", max_tokens: 4096 } },
  { name: "低搜索量，900 tokens，只取整理结论", options: { budget: "low", max_tokens: 900, types: ["observation"] } },
  { name: "低搜索量，900 tokens，整理结论优先", options: { budget: "low", max_tokens: 900, prefer_observations: true } },
];

export async function compare(run: Trial) {
  const results = [];
  for (const { name, options } of settings) {
    const perQuestion = [];
    for (const p of probes) {
      const start = performance.now();
      const rows = await run.recall(p.question, options);
      const ms = Math.round(performance.now() - start);
      const compact = rows.join("\n").slice(0, 2000).split("\n");
      perQuestion.push({ raw: evidence(p, rows).complete, bounded: evidence(p, compact).complete, ms, rows: rows.length });
    }
    const hits = perQuestion.filter(q => q.raw).length, bounded = perQuestion.filter(q => q.bounded).length;
    const top5 = perQuestion.filter(q => q.bounded && q.bounded <= 5).length;
    console.log(name, "前5条、截断后、原始返回", top5, bounded, hits);
    results.push({ name, perQuestion, hits, bounded, top5 });
  }
  return results;
}

// A separate replay after the ranking sweep. Answers and ranks refer to the exact same bounded text.
export async function replayPreferred(run: Trial, model: Services["models"]["primary"]) {
  const trials = [];
  for (let i = 0; i < probes.length; i += 4) {
    const batch = await Promise.all(probes.slice(i, i + 4).map(async p => {
      const rows = await run.recall(p.question, { budget: "low", max_tokens: 900, prefer_observations: true });
      const text = rows.join("\n").slice(0, 2000);
      const options = p.choices.map((s, j) => letter(j) + ". " + s).join("\n");
      const guess = await choose(model, p.question, options, text);
      return { question: p.question, guess, correct: guess === letter(p.answer), rows: text.split("\n"),
        ...evidence(p, text.split("\n")) };
    }));
    trials.push(...batch);
  }
  return trials;
}
