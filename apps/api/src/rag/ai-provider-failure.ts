import { HttpException } from '@nestjs/common';

const PROVIDER_STATUS_CODES: Record<number, string> = {
  401: 'AI_PROVIDER_AUTH',
  402: 'AI_PROVIDER_CREDITS',
  403: 'AI_PROVIDER_FORBIDDEN',
  404: 'AI_PROVIDER_MODEL_NOT_FOUND',
  408: 'AI_PROVIDER_TIMEOUT',
  429: 'AI_PROVIDER_RATE_LIMIT',
  504: 'AI_PROVIDER_TIMEOUT',
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : null;
}

function numericStatus(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * Cuerpo del error del proveedor cuando falla **en mitad del stream**: el SDK
 * construye un `APIError` sin `status` y el código y el mensaje solo viajan en
 * `error.error`. Sin leerlo, la traza y la interfaz no pueden saber qué pasó.
 */
function providerStatus(error: unknown): number | null {
  const body = asRecord(asRecord(error)?.error);
  return (
    numericStatus((error as { status?: unknown } | null)?.status) ??
    numericStatus(body?.code)
  );
}

/**
 * Traduce el fallo del proveedor de IA a un código corto y seguro para el
 * seguimiento administrativo (la persona usuaria sigue viendo un mensaje
 * genérico). Devuelve `null` cuando el error no proviene del proveedor.
 */
export function classifyAiProviderFailure(error: unknown): string | null {
  if (error instanceof HttpException) {
    return /AI gateway is not configured/i.test(error.message)
      ? 'AI_GATEWAY_NOT_CONFIGURED'
      : null;
  }

  if (error && typeof error === 'object') {
    const name = (error as { name?: unknown }).name;
    if (name === 'APIConnectionTimeoutError') return 'AI_PROVIDER_TIMEOUT';
    if (name === 'APIConnectionError') return 'AI_PROVIDER_UNREACHABLE';
  }

  const status = providerStatus(error);
  if (status === null) {
    return null;
  }

  const known = PROVIDER_STATUS_CODES[status];
  if (known) return known;
  if (status >= 500) return 'AI_PROVIDER_UNAVAILABLE';
  return null;
}

/** Código que ve la interfaz: distingue «falta saldo» de un fallo cualquiera. */
export type ClientStreamErrorCode =
  'CHAT_AI_UNAVAILABLE' | 'CHAT_STREAM_FAILED';

/**
 * Marca de que el proveedor agotó su presupuesto. Se exige una **frase** de
 * dinero —«key limit», «credit balance», «insufficient credits»— y una de
 * agotamiento. La frase, y no una palabra suelta, es lo que separa «Key limit
 * exceeded» (no hay saldo) de mensajes que solo mencionan dinero de paso:
 * «Rate limit exceeded: free-models-per-day. Add 10 credits» y
 * «exceeded the allowed number of policy violations» se leían como falta de
 * saldo y escondían el reintento que sí funciona.
 */
const BUDGET_PHRASE =
  /\b(?:key|api\s+key|credit|credits|budget|quota|balance|saldo|presupuesto)\s+(?:limit|balance|quota|budget|exhausted)\b|\binsufficient\s+(?:credits?|funds|balance|quota)\b|\bcredit\s+balance\b|\bno\s+(?:credits?|balance|saldo)\b/iu;
const EXHAUSTED_WORD =
  /\b(?:limit|exceeded|exhausted|insufficient|reached|agotad[oa]|superad[oa])\b/iu;

/**
 * Traduce el fallo del proveedor a un código **para la interfaz**, sin cambiar
 * el que se guarda para seguimiento (`classifyAiProviderFailure`).
 *
 * Solo la falta de saldo merece un mensaje propio: reintentar la misma consulta
 * no puede funcionar hasta que el operador recargue. Cualquier otra causa
 * (autorización, límite por minuto, caída) conserva el mensaje genérico que ya
 * invita a reintentar.
 */
export function clientStreamErrorCode(error: unknown): ClientStreamErrorCode {
  const record = asRecord(error);
  const body = asRecord(record?.error);
  const metadata = asRecord(body?.metadata);
  const status = providerStatus(error);

  const limitSource = textOf(metadata?.limit_source);
  if (limitSource) {
    // Presupuesto «en vuelo»: es un tope momentáneo de concurrencia, no falta
    // de saldo. Reintentar sí puede funcionar.
    return limitSource === 'openrouter_in_flight_budget'
      ? 'CHAT_STREAM_FAILED'
      : 'CHAT_AI_UNAVAILABLE';
  }

  if (textOf(body?.code) === 'insufficient_quota') return 'CHAT_AI_UNAVAILABLE';
  if (status === 402) return 'CHAT_AI_UNAVAILABLE';

  // 401 (credencial inválida) y 429 (demasiadas peticiones) nunca son saldo.
  if (status === 401 || status === 429) return 'CHAT_STREAM_FAILED';

  const message = `${textOf(body?.message)} ${textOf(record?.message)}`;
  const looksLikeBudget =
    BUDGET_PHRASE.test(message) && EXHAUSTED_WORD.test(message);

  if (status === 403 || status === null) {
    return looksLikeBudget ? 'CHAT_AI_UNAVAILABLE' : 'CHAT_STREAM_FAILED';
  }

  return 'CHAT_STREAM_FAILED';
}
