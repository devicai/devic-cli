type Charge = { costUsd: number | null; tokens: number | null; cached: number | null };
type Billing = { executor: Charge; supervisor: Charge; combined: Charge };
type Run = {
  id: string;
  status: string;
  host?: { startedAt?: string };
  turns: { createdAt: string; usage?: { inputTokens: number; outputTokens: number }; calls?: unknown[] }[];
};
type Experiment = {
  id: string;
  name: string;
  status: string;
  datasetId: string;
  runs: Run[];
  billing?: Billing & { runs: Record<string, Billing> };
  results?: { scope: string; version: number; value: { verdict?: string } }[];
  goalReport?: unknown;
};

function experiment(data: unknown): Experiment {
  const e = data as Experiment;
  if (!Array.isArray(e?.runs) || typeof e.status !== 'string') {
    throw new Error('Expected an experiment with runs and status.');
  }
  return e;
}

function mean(values: number[]) {
  return values.length && values.every(n => Number.isFinite(n) && n >= 0)
    ? values.reduce((total, n) => total + n, 0) / values.length : null;
}

function latest(e: Experiment) {
  const results = new Map<string, NonNullable<Experiment['results']>[number]>();
  for (const row of e.results ?? []) {
    const prev = results.get(row.scope);
    if (!prev || row.version >= prev.version) results.set(row.scope, row);
  }
  return results;
}

export function inspectRun(data: unknown, runId: string) {
  const e = experiment(data);
  const run = e.runs.find(r => r.id === runId);
  if (!run) throw new Error('Run not found in this experiment.');
  return {
    experimentId: e.id, datasetId: e.datasetId, run,
    result: latest(e).get(runId) ?? null,
    billing: e.billing?.runs?.[runId] ?? null,
  };
}

// A final result can disagree with individual turn decisions. Keep Devic's
// latest run grades separate from the service's configurable goal report.
export function kpis(data: unknown) {
  const e = experiment(data);
  const results = latest(e);
  const byStatus: Record<string, number> = Object.create(null);
  const grades = { pass: 0, review: 0, fail: 0, ungraded: 0 };
  const gaps: number[] = [], durations: number[] = [], tokens: number[] = [];
  let toolCalls = 0;
  for (const r of e.runs) {
    byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    const turns = r.turns;
    for (const t of turns) toolCalls += t.calls?.length ?? 0;
    const grade = results.get(r.id)?.value?.verdict;
    if (r.status !== 'completed') {
      grades.ungraded++;
      continue;
    }
    if (grade === 'pass' || grade === 'review' || grade === 'fail') grades[grade]++;
    else grades.ungraded++;
    for (let i = 1; i < turns.length; i++) {
      gaps.push(Date.parse(turns[i].createdAt) - Date.parse(turns[i - 1].createdAt));
    }
    durations.push(Date.parse(turns.at(-1)?.createdAt ?? '') - Date.parse(r.host?.startedAt ?? ''));
    tokens.push(turns.length ? turns.reduce((n, t) =>
      t.usage ? n + t.usage.inputTokens + t.usage.outputTokens : NaN, 0) : NaN);
  }
  const graded = e.runs.length - grades.ungraded;
  const { executor, supervisor, combined } = e.billing ?? {};
  return {
    id: e.id, name: e.name, status: e.status, datasetId: e.datasetId,
    runs: { total: e.runs.length, completed: byStatus.completed ?? 0, byStatus },
    grades, graded, passRatePct: graded ? 100 * grades.pass / graded : null,
    toolCalls, meanMessageLatencyMs: mean(gaps), meanRunDurationMs: mean(durations),
    meanExecutorTokensPerRun: mean(tokens),
    billing: { executor: executor ?? null, supervisor: supervisor ?? null, combined: combined ?? null },
    goalReport: e.goalReport ?? null, verdict: results.get('experiment')?.value?.verdict ?? null,
  };
}
