import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { classifyStreamFailure, clientStreamErrorCode } from './stream-failure';

describe('classifyStreamFailure', () => {
  it('prioriza la causa del proveedor de IA', () => {
    expect(classifyStreamFailure({ status: 402 })).toBe('AI_PROVIDER_CREDITS');
    expect(
      classifyStreamFailure(
        new ServiceUnavailableException('The AI gateway is not configured.'),
      ),
    ).toBe('AI_GATEWAY_NOT_CONFIGURED');
    expect(
      classifyStreamFailure(
        new ServiceUnavailableException(
          'The RAG answer provider returned no answer.',
        ),
      ),
    ).toBe('AI_PROVIDER_EMPTY_ANSWER');
  });

  it('registra la causa de una cuota agotada en mitad del stream', () => {
    // El SDK deja el código en el cuerpo cuando el error llega con el stream ya
    // abierto: sin leerlo, la traza diría «fallo genérico» y la interfaz
    // «no hay saldo», dos relatos distintos del mismo hecho.
    expect(
      classifyStreamFailure({
        error: { code: 403, message: 'Key limit exceeded' },
        message: 'Key limit exceeded',
      }),
    ).toBe('AI_PROVIDER_FORBIDDEN');
  });

  it('distingue la fase de persistencia del turno', () => {
    expect(
      classifyStreamFailure(
        new ConflictException('The chat request conflicts with current data.'),
      ),
    ).toBe('CHAT_PERSISTENCE_CONFLICT');
    expect(
      classifyStreamFailure(
        new NotFoundException('The requested chat resource was not found.'),
      ),
    ).toBe('CHAT_TURN_NOT_FOUND');
    expect(
      classifyStreamFailure(
        new BadRequestException('The chat request is invalid.'),
      ),
    ).toBe('CHAT_TURN_REJECTED');
    expect(
      classifyStreamFailure(
        new ForbiddenException('The chat request is not authorized.'),
      ),
    ).toBe('CHAT_NOT_AUTHORIZED');
    expect(
      classifyStreamFailure(
        new ServiceUnavailableException(
          'The chat store is temporarily unavailable.',
        ),
      ),
    ).toBe('CHAT_STORE_UNAVAILABLE');
  });

  it('usa el código genérico cuando no reconoce la causa', () => {
    expect(classifyStreamFailure(new Error('unexpected'))).toBe(
      'CHAT_STREAM_FAILED',
    );
    expect(classifyStreamFailure(undefined)).toBe('CHAT_STREAM_FAILED');
  });
});

describe('clientStreamErrorCode', () => {
  it.each([
    ['créditos agotados (402)', { status: 402 }, 'CHAT_AI_UNAVAILABLE'],
    [
      'tope de la clave agotado (403)',
      { status: 403, message: 'Key limit exceeded' },
      'CHAT_AI_UNAVAILABLE',
    ],
    [
      'presupuesto de espacio de trabajo agotado',
      {
        status: 403,
        error: { metadata: { limit_source: 'workspace_budget' } },
      },
      'CHAT_AI_UNAVAILABLE',
    ],
    [
      'tope informado por el cuerpo del error',
      { error: { metadata: { limit_source: 'key_limit' } } },
      'CHAT_AI_UNAVAILABLE',
    ],
    [
      'falta de saldo en mitad del stream (sin `status`)',
      { error: { code: 403, message: 'Key limit exceeded' } },
      'CHAT_AI_UNAVAILABLE',
    ],
    [
      'falta de saldo en mitad del stream con solo el mensaje',
      { error: { message: 'Key limit exceeded' } },
      'CHAT_AI_UNAVAILABLE',
    ],
    // Contraejemplos: mencionan dinero o «exceeded» sin que falte saldo. Si se
    // clasifican como cuota se esconde el reintento que sí funciona.
    [
      'límite diario de modelos gratuitos en mitad del stream',
      {
        error: {
          message:
            'Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day',
        },
      },
      'CHAT_STREAM_FAILED',
    ],
    [
      'violaciones de política acumuladas (403)',
      {
        status: 403,
        message:
          'Your account has exceeded the allowed number of policy violations',
      },
      'CHAT_STREAM_FAILED',
    ],
    [
      'cuota de la plataforma sin tope de clave',
      { error: { message: 'You exceeded your current quota' } },
      'CHAT_STREAM_FAILED',
    ],
    [
      'cuota insuficiente informada como código',
      { error: { code: 'insufficient_quota' } },
      'CHAT_AI_UNAVAILABLE',
    ],
    [
      'presupuesto momentáneo de concurrencia',
      {
        status: 403,
        error: { metadata: { limit_source: 'openrouter_in_flight_budget' } },
      },
      'CHAT_STREAM_FAILED',
    ],
    [
      'credencial inválida (401)',
      { status: 401, message: 'Invalid API key' },
      'CHAT_STREAM_FAILED',
    ],
    [
      'demasiadas peticiones (429)',
      { status: 429, message: 'Rate limit exceeded' },
      'CHAT_STREAM_FAILED',
    ],
    [
      'prohibición sin relación con el saldo (403)',
      { status: 403, message: 'Forbidden' },
      'CHAT_STREAM_FAILED',
    ],
    [
      'límite por minuto sin `status` (429 en vuelo)',
      { error: { message: 'Rate limit exceeded' } },
      'CHAT_STREAM_FAILED',
    ],
    ['error del servidor (500)', { status: 500 }, 'CHAT_STREAM_FAILED'],
    [
      'rechazo de autorización del chat',
      new ForbiddenException('The chat request is not authorized.'),
      'CHAT_STREAM_FAILED',
    ],
    ['error desconocido', new Error('unexpected'), 'CHAT_STREAM_FAILED'],
    ['sin error', undefined, 'CHAT_STREAM_FAILED'],
  ])('traduce %s', (_label, error, expected) => {
    expect(clientStreamErrorCode(error)).toBe(expected);
  });
});
