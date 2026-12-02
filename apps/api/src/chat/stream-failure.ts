import { HttpException } from '@nestjs/common';
import { classifyAiProviderFailure } from '../rag/ai-provider-failure';

/**
 * Traduce el fallo de un turno de chat a un código corto y seguro para el
 * seguimiento administrativo. Prioriza la causa del proveedor de IA y luego
 * distingue las fases de persistencia del turno. La persona usuaria siempre
 * recibe el mensaje genérico.
 */
export function classifyStreamFailure(error: unknown): string {
  const providerCode = classifyAiProviderFailure(error);
  if (providerCode) return providerCode;

  if (error instanceof HttpException) {
    if (/provider returned no answer/i.test(error.message)) {
      return 'AI_PROVIDER_EMPTY_ANSWER';
    }

    switch (error.getStatus()) {
      case 409:
        return 'CHAT_PERSISTENCE_CONFLICT';
      case 404:
        return 'CHAT_TURN_NOT_FOUND';
      case 400:
        return 'CHAT_TURN_REJECTED';
      case 403:
        return 'CHAT_NOT_AUTHORIZED';
      case 503:
        return 'CHAT_STORE_UNAVAILABLE';
      default:
        return 'CHAT_STREAM_FAILED';
    }
  }

  return 'CHAT_STREAM_FAILED';
}

/** Código que ve la interfaz: distingue «falta saldo» de un fallo cualquiera. */
export type ClientStreamErrorCode =
  'CHAT_AI_UNAVAILABLE' | 'CHAT_STREAM_FAILED';

/**
 * Marca de que el proveedor agotó su presupuesto. Se exigen dos señales: una
 * palabra de dinero (clave, crédito, presupuesto…) y una de agotamiento. Así
 * «rate limit exceeded» (429, esperar y reintentar) no se confunde con «Key
 * limit exceeded» (403, no hay saldo).
 */
const BUDGET_WORD =
  /\b(?:key|credit|credits|budget|account|balance|spend|spending|quota|saldo|credito|presupuesto)\b/iu;
const EXHAUSTED_WORD =
  /\b(?:limit|exceeded|exhausted|insufficient|reached|agotad[oa]|superad[oa])\b/iu;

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
 * Traduce el fallo del turno a un código **para la interfaz**, sin cambiar el
 * que se guarda para seguimiento (`classifyStreamFailure`).
 *
 * Solo la falta de saldo merece un mensaje propio: reintentar la misma consulta
 * no puede funcionar hasta que el operador recargue. Cualquier otra causa
 * (autorización, límite por minuto, caída) conserva el mensaje genérico que ya
 * invita a reintentar.
 *
 * El cuerpo del error se lee de `error.error`: cuando el proveedor falla **en
 * mitad del stream**, el SDK construye un `APIError` sin `status` y el código y
 * el mensaje solo viajan ahí.
 */
export function clientStreamErrorCode(error: unknown): ClientStreamErrorCode {
  const record = asRecord(error);
  const body = asRecord(record?.error);
  const metadata = asRecord(body?.metadata);
  const status =
    numericStatus(record?.status) ?? numericStatus(body?.code) ?? null;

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
    BUDGET_WORD.test(message) && EXHAUSTED_WORD.test(message);

  if (status === 403 || status === null) {
    return looksLikeBudget ? 'CHAT_AI_UNAVAILABLE' : 'CHAT_STREAM_FAILED';
  }

  return 'CHAT_STREAM_FAILED';
}
