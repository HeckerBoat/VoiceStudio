/**
 * Client backstop for a single /generate request.
 *
 * The backend bounds every phase of a generate itself and answers with a
 * descriptive error when one runs out. Since the compute-time budget was
 * removed (owner decision, 2026-12-15) the only bound on one job is the wedge
 * cap — a slow render is never abandoned — so this client abort exists only
 * for a backend that has gone silent. It must therefore outlast the backend's
 * longest legitimate bound: aborting first reports a failure while the job is
 * still running (and later lands in history).
 *
 * The values mirror the backend defaults in backend/services/model_manager.py
 * and are held equal by tests/test_generate_abort_budget.py:
 *
 * - modelLoad: cold-load ceiling, OMNIVOICE_MODEL_LOAD_TIMEOUT
 * - queueWait: GPU queue wait, OMNIVOICE_GPU_QUEUE_TIMEOUT_S
 * - executionBase: the per-job bound, OMNIVOICE_JOB_WEDGE_CAP_S (24 h)
 * - progressExtensionCap / progressExtensionBudgets: heartbeat extension,
 *   max(OMNIVOICE_PROGRESS_EXTENSION_CAP_S, budgets x execution budget)
 *
 * Operators can raise those bounds through the environment; the backend
 * reports its active values at GET /generate/budget, and the larger of each
 * reported value and its default is used. The margin covers scheduling jitter.
 */
export const BACKEND_GENERATE_BUDGET_S = {
  modelLoad: 1200,
  queueWait: 1800,
  executionBase: 86400,
  progressExtensionCap: 1800,
  progressExtensionBudgets: 3,
} as const;

const CLIENT_MARGIN_S = 60;

export type ReportedGenerateBudget = Partial<
  Record<'modelLoad' | 'queueWait' | 'executionBase' | 'progressExtensionCap', unknown>
>;

/** Milliseconds before the client gives up on a /generate. */
export function generateAbortMs(reported: ReportedGenerateBudget = {}): number {
  const raise = (
    key: 'modelLoad' | 'queueWait' | 'executionBase' | 'progressExtensionCap',
  ): number => {
    const value = reported[key];
    const base = BACKEND_GENERATE_BUDGET_S[key];
    return typeof value === 'number' && Number.isFinite(value) ? Math.max(base, value) : base;
  };
  const budget = {
    ...BACKEND_GENERATE_BUDGET_S,
    modelLoad: raise('modelLoad'),
    queueWait: raise('queueWait'),
    executionBase: raise('executionBase'),
    progressExtensionCap: raise('progressExtensionCap'),
  };
  const extension = Math.max(
    budget.progressExtensionCap,
    budget.progressExtensionBudgets * budget.executionBase,
  );
  return Math.ceil(
    (budget.modelLoad + budget.queueWait + budget.executionBase + extension + CLIENT_MARGIN_S) *
      1000,
  );
}
