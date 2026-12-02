/**
 * Presupuesto del proveedor de IA: cuánto se ha gastado del tope que de verdad
 * bloquea las peticiones.
 *
 * El 2026-11-30 la clave agotó su tope sin aviso previo y el chat dejó de
 * responder. El tope que bloquea no es `usage` (histórico acumulado) sino el
 * presupuesto efectivo que el proveedor informa; aquí se traduce esa respuesta a
 * un estado que el operador puede leer antes de que falle la primera consulta.
 *
 * Este módulo no depende de Nest: recibe la respuesta y devuelve un estado. La
 * lectura de red vive en `readProviderBudget`, para que el parseo se pueda
 * probar sin red y la sonda no arrastre dependencias.
 */

export type ProviderBudgetStatus =
  'ok' | 'warning' | 'exhausted' | 'unknown' | 'unavailable' | 'not_applicable';

export interface ProviderBudgetSnapshot {
  status: ProviderBudgetStatus;
  /** Ámbito del tope: `key_limit`, `member`, `workspace`, … */
  scope: string | null;
  limitUsd: number | null;
  spendUsd: number | null;
  remainingUsd: number | null;
  /** 0–100 con un decimal; `null` si no se puede calcular. */
  percentUsed: number | null;
  /** ISO de la ventana que reinicia el tope, si el proveedor lo informa. */
  resetsAt: string | null;
  /** ISO del sondeo que produjo esta instantánea. */
  checkedAt: string | null;
  /** HTTP de la consulta fallida; `null` si la sonda no llegó a responder. */
  httpStatus: number | null;
}

/** A partir de aquí se avisa, aunque todavía se pueda responder. */
export const BUDGET_WARNING_RATIO = 0.7;

/** Plazo de la sonda: un tope de lectura no debe retener el proceso. */
const DEFAULT_TIMEOUT_MS = 5_000;

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isoOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Porcentaje con un decimal. Se usa también para decidir el umbral, para que
 * el número que ve el operador y el estado no puedan contradecirse. */
function percentUsed(
  spendUsd: number | null,
  limitUsd: number | null,
): number | null {
  if (spendUsd === null || limitUsd === null || limitUsd <= 0) return null;
  const percent = Math.round((spendUsd / limitUsd) * 1_000) / 10;
  if (!Number.isFinite(percent)) return null;
  return Math.min(100, Math.max(0, percent));
}

/**
 * Clasifica el tope. `remainingUsd` manda cuando el proveedor lo informa: es la
 * cifra que de verdad bloquea, y sin ella `limit`/`spend` pueden mentir (un
 * presupuesto con `spend` desfasado y `remaining` a cero se veía como `ok`).
 *
 * `unknown` significa «no hay un tope verificable», que es justo lo que hay que
 * ver cuando la clave se creó sin límite: callarlo devolvía al silencio del 30-11.
 */
export function classifyProviderBudget(
  limitUsd: number | null,
  spendUsd: number | null,
  remainingUsd: number | null = null,
): Exclude<ProviderBudgetStatus, 'unavailable' | 'not_applicable'> {
  const remaining = finiteOrNull(remainingUsd);
  if (remaining !== null && remaining <= 0) return 'exhausted';

  if (limitUsd === null || spendUsd === null) return 'unknown';
  if (!Number.isFinite(limitUsd) || limitUsd <= 0) return 'unknown';
  if (!Number.isFinite(spendUsd) || spendUsd < 0) return 'unknown';

  // Sin dato de restante, el gasto que alcanza el tope ya lo agotó.
  if (remaining === null && spendUsd >= limitUsd) return 'exhausted';

  const percent = percentUsed(spendUsd, limitUsd);
  if (percent === null) return 'unknown';
  // `>=`: no se deja el aviso a un céntimo de distancia.
  if (percent >= BUDGET_WARNING_RATIO * 100) return 'warning';
  return 'ok';
}

/**
 * Instantánea sin datos. `checkedAt` nulo significa «todavía no se ha sondeado»;
 * el servicio lo rellena con la hora del intento.
 */
export function createEmptyBudgetSnapshot(
  status: ProviderBudgetStatus,
  checkedAt: string | null = null,
): ProviderBudgetSnapshot {
  return {
    status,
    scope: null,
    limitUsd: null,
    spendUsd: null,
    remainingUsd: null,
    percentUsed: null,
    resetsAt: null,
    checkedAt,
    httpStatus: null,
  };
}

interface BudgetCandidate {
  scope: string;
  limitUsd: number | null;
  spendUsd: number | null;
  remainingUsd: number | null;
  resetsAt: string | null;
}

function candidateFromEffective(record: Record<string, unknown>) {
  const effective = record.effective_budget;
  if (!effective || typeof effective !== 'object') return null;
  const budget = effective as Record<string, unknown>;
  const limitUsd = finiteOrNull(budget.limit_usd);
  if (limitUsd === null) return null;
  return {
    scope: isoOrNull(budget.scope) ?? 'effective',
    limitUsd,
    spendUsd: finiteOrNull(budget.spend_usd),
    remainingUsd: finiteOrNull(budget.remaining_usd),
    resetsAt: isoOrNull(budget.resets_at),
  } satisfies BudgetCandidate;
}

function candidateFromKeyLimit(record: Record<string, unknown>) {
  const limitUsd = finiteOrNull(record.limit);
  const limitRemaining = finiteOrNull(record.limit_remaining);
  if (limitUsd === null || limitRemaining === null) return null;
  return {
    scope: 'key_limit',
    limitUsd,
    spendUsd: limitUsd - limitRemaining,
    remainingUsd: limitRemaining,
    resetsAt: null,
  } satisfies BudgetCandidate;
}

/** Completa la pareja gasto/restante cuando solo viene una de las dos. */
function normalizeCandidate(candidate: BudgetCandidate): BudgetCandidate {
  const { limitUsd, spendUsd, remainingUsd } = candidate;
  if (spendUsd === null && remainingUsd !== null && limitUsd !== null) {
    return { ...candidate, spendUsd: limitUsd - remainingUsd };
  }
  if (remainingUsd === null && spendUsd !== null && limitUsd !== null) {
    return { ...candidate, remainingUsd: limitUsd - spendUsd };
  }
  return candidate;
}

function remainingRank(candidate: BudgetCandidate): number {
  return candidate.remainingUsd ?? Number.POSITIVE_INFINITY;
}

/**
 * Elige el tope que bloquea primero entre los dos que informa el proveedor. La
 * documentación dice que `effective_budget` ya es el más restrictivo, pero si el
 * tope de la clave está más cerca, se informa ese: un `ok` falso es peor que un
 * aviso de más.
 */
function pickCandidate(
  effective: BudgetCandidate | null,
  keyLimit: BudgetCandidate | null,
): BudgetCandidate | null {
  if (!effective) return keyLimit;
  if (!keyLimit) return effective;
  const a = normalizeCandidate(effective);
  const b = normalizeCandidate(keyLimit);
  if (a.remainingUsd !== null && a.remainingUsd <= 0) return a;
  if (b.remainingUsd !== null && b.remainingUsd <= 0) return b;
  return remainingRank(b) < remainingRank(a) ? b : a;
}

/**
 * Traduce `GET /key` a una instantánea. `usage` no se usa: es histórico
 * acumulado y tras el primer reinicio daría «agotado» para siempre.
 */
export function parseProviderBudget(
  payload: unknown,
  checkedAt: string,
): ProviderBudgetSnapshot {
  const data = (payload as { data?: unknown } | null | undefined)?.data;
  if (!data || typeof data !== 'object') {
    return createEmptyBudgetSnapshot('unknown', checkedAt);
  }
  const record = data as Record<string, unknown>;

  const picked = pickCandidate(
    candidateFromEffective(record),
    candidateFromKeyLimit(record),
  );
  if (!picked) return createEmptyBudgetSnapshot('unknown', checkedAt);

  const candidate = normalizeCandidate(picked);
  return {
    status: classifyProviderBudget(
      candidate.limitUsd,
      candidate.spendUsd,
      candidate.remainingUsd,
    ),
    scope: candidate.scope,
    limitUsd: candidate.limitUsd,
    spendUsd: candidate.spendUsd,
    remainingUsd: candidate.remainingUsd,
    percentUsed: percentUsed(candidate.spendUsd, candidate.limitUsd),
    resetsAt: candidate.resetsAt,
    checkedAt,
    httpStatus: null,
  };
}

export interface ProviderBudgetReaderOptions {
  /** Clave del proveedor; `null` cuando no hay ninguna configurada. */
  apiKey: string | null;
  /** Base del gateway compatible con OpenAI. */
  baseUrl: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
}

/** Token de inyección: permite sustituir la sonda por un doble en las pruebas. */
export const PROVIDER_BUDGET_READER = Symbol('PROVIDER_BUDGET_READER');

export type ProviderBudgetReader = (
  options: ProviderBudgetReaderOptions,
) => Promise<ProviderBudgetSnapshot>;

/**
 * Lee el presupuesto. Es una consulta de metadatos: no genera tokens ni consume
 * saldo. Nunca lanza, nunca registra y nunca devuelve la clave: cualquier fallo
 * se traduce a `unavailable`, que es visible sin romper nada. El código HTTP se
 * conserva para distinguir una clave inválida (401) de una caída de red.
 */
export async function readProviderBudget(
  options: ProviderBudgetReaderOptions,
): Promise<ProviderBudgetSnapshot> {
  const now = options.now ?? (() => new Date());
  const checkedAt = now().toISOString();
  if (!options.apiKey) {
    return createEmptyBudgetSnapshot('not_applicable', checkedAt);
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const url = `${options.baseUrl.replace(/\/+$/u, '')}/key`;
  try {
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${options.apiKey}` },
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    if (!response.ok) {
      return {
        ...createEmptyBudgetSnapshot('unavailable', checkedAt),
        httpStatus: response.status,
      };
    }
    const payload: unknown = await response.json();
    return parseProviderBudget(payload, checkedAt);
  } catch {
    return createEmptyBudgetSnapshot('unavailable', checkedAt);
  }
}
