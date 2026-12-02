import {
  BUDGET_WARNING_RATIO,
  classifyProviderBudget,
  createEmptyBudgetSnapshot,
  parseProviderBudget,
  readProviderBudget,
} from './provider-budget';

const CHECKED_AT = '2026-12-02T05:00:00.000Z';

/**
 * Respuesta con la forma que documenta el proveedor (`GET /key`). Es sintética:
 * esta sesión no puede llamar al proveedor para capturar una real.
 */
const documentedPayload = {
  data: {
    label: 'avend-produccion',
    usage: 12.34,
    limit: 10,
    limit_remaining: 7,
    limit_reset: 'monthly',
    effective_budget: {
      scope: 'workspace',
      limit_usd: 4,
      spend_usd: 3,
      remaining_usd: 1,
      resets_at: '2027-01-01T00:00:00.000Z',
    },
  },
};

describe('classifyProviderBudget', () => {
  it.each([
    ['sin gasto', 4, 0, null, 'ok'],
    ['por debajo del aviso', 4, 1, null, 'ok'],
    ['justo al 70 %', 4, 2.8, null, 'warning'],
    ['un céntimo antes del 70 %', 4, 2.79, null, 'ok'],
    ['por encima del aviso', 4, 3.5, null, 'warning'],
    ['tope consumido', 4, 4, null, 'exhausted'],
    ['gasto por encima del tope', 4, 5, null, 'exhausted'],
    ['sin tope informado', null, 1, null, 'unknown'],
    ['tope cero', 0, 0, null, 'unknown'],
    ['tope negativo', -1, 0, null, 'unknown'],
    ['tope no finito', Number.NaN, 1, null, 'unknown'],
    ['gasto no finito', 4, Number.NaN, null, 'unknown'],
    ['gasto negativo', 4, -1, null, 'unknown'],
    ['sin gasto informado', 4, null, null, 'unknown'],
    // El restante manda cuando viene: es la cifra que bloquea de verdad.
    ['restante agotado con gasto bajo', 4, 1, 0, 'exhausted'],
    ['restante negativo', 4, 1, -0.5, 'exhausted'],
    ['restante disponible con gasto alto', 4, 4, 1, 'warning'],
    ['restante ignorado si no es número', 4, 1, Number.NaN, 'ok'],
  ] as const)(
    'clasifica %s',
    (_label, limitUsd, spendUsd, remainingUsd, expected) => {
      expect(classifyProviderBudget(limitUsd, spendUsd, remainingUsd)).toBe(
        expected,
      );
    },
  );

  it('usa el 70 % como umbral documentado', () => {
    expect(BUDGET_WARNING_RATIO).toBe(0.7);
  });
});

describe('parseProviderBudget', () => {
  it('usa el presupuesto efectivo e ignora el histórico `usage`', () => {
    const snapshot = parseProviderBudget(documentedPayload, CHECKED_AT);

    expect(snapshot).toEqual({
      status: 'warning',
      scope: 'workspace',
      limitUsd: 4,
      spendUsd: 3,
      remainingUsd: 1,
      percentUsed: 75,
      resetsAt: '2027-01-01T00:00:00.000Z',
      checkedAt: CHECKED_AT,
      httpStatus: null,
    });
  });

  it('sin presupuesto efectivo cae al tope de la clave menos lo que queda', () => {
    const snapshot = parseProviderBudget(
      { data: { usage: 50, limit: 10, limit_remaining: 4 } },
      CHECKED_AT,
    );

    expect(snapshot).toMatchObject({
      status: 'ok',
      scope: 'key_limit',
      limitUsd: 10,
      spendUsd: 6,
      remainingUsd: 4,
      percentUsed: 60,
    });
  });

  it('trata `limit: null` como tope no verificable, no como saldo agotado', () => {
    const snapshot = parseProviderBudget(
      { data: { usage: 50, limit: null, limit_remaining: null } },
      CHECKED_AT,
    );

    expect(snapshot).toEqual(createEmptyBudgetSnapshot('unknown', CHECKED_AT));
  });

  it('acepta una ventana semanal sin reinicio en formato de fecha', () => {
    const snapshot = parseProviderBudget(
      { data: { limit: 4, limit_remaining: 0.4, limit_reset: 'weekly' } },
      CHECKED_AT,
    );

    expect(snapshot).toMatchObject({
      status: 'warning',
      // `limit_reset` es el nombre de la ventana, no un instante ISO: se omite.
      resetsAt: null,
      percentUsed: 90,
    });
  });

  it('deriva el gasto del restante cuando el proveedor no lo informa', () => {
    const snapshot = parseProviderBudget(
      {
        data: {
          effective_budget: {
            scope: 'workspace',
            limit_usd: 4,
            remaining_usd: 1,
          },
        },
      },
      CHECKED_AT,
    );

    expect(snapshot).toMatchObject({
      status: 'warning',
      spendUsd: 3,
      remainingUsd: 1,
      percentUsed: 75,
    });
  });

  it('se declara agotado cuando el restante es cero aunque el gasto no llegue al tope', () => {
    const snapshot = parseProviderBudget(
      {
        data: {
          effective_budget: {
            scope: 'workspace',
            limit_usd: 4,
            spend_usd: 1,
            remaining_usd: 0,
          },
        },
      },
      CHECKED_AT,
    );

    expect(snapshot).toMatchObject({
      status: 'exhausted',
      spendUsd: 1,
      remainingUsd: 0,
    });
  });

  it('informa el tope más restrictivo de los dos que publica el proveedor', () => {
    const snapshot = parseProviderBudget(
      {
        data: {
          limit: 10,
          limit_remaining: 0.4,
          effective_budget: {
            scope: 'workspace',
            limit_usd: 4,
            spend_usd: 1,
            remaining_usd: 3,
          },
        },
      },
      CHECKED_AT,
    );

    // El tope de la clave está a 0,4 USD; el de espacio de trabajo a 3.
    expect(snapshot).toMatchObject({
      scope: 'key_limit',
      remainingUsd: 0.4,
      status: 'warning',
    });
  });

  it.each([
    ['sin cuerpo', undefined],
    ['sin `data`', {}],
    ['con `data` que no es objeto', { data: 'nada' }],
    ['con `data` vacío', { data: {} }],
  ])('devuelve `unknown` %s', (_label, payload) => {
    expect(parseProviderBudget(payload, CHECKED_AT)).toEqual(
      createEmptyBudgetSnapshot('unknown', CHECKED_AT),
    );
  });

  it('no se queda en `unknown` si el presupuesto efectivo viene sin tope pero la clave lo trae', () => {
    const snapshot = parseProviderBudget(
      {
        data: {
          effective_budget: { scope: 'workspace', limit_usd: null },
          limit: 10,
          limit_remaining: 8,
        },
      },
      CHECKED_AT,
    );

    expect(snapshot).toMatchObject({
      status: 'ok',
      scope: 'key_limit',
      limitUsd: 10,
      spendUsd: 2,
    });
  });
});

describe('readProviderBudget', () => {
  const baseUrl = 'https://openrouter.ai/api/v1';

  function fakeFetch(
    implementation: () => Promise<unknown>,
  ): jest.Mock<Promise<Response>> {
    return jest.fn(implementation) as unknown as jest.Mock<Promise<Response>>;
  }

  function response(
    payload: unknown,
    ok = true,
    status = ok ? 200 : 500,
  ): Response {
    return {
      ok,
      status,
      json: () => Promise.resolve(payload),
    } as unknown as Response;
  }

  it('consulta `/key` con la clave y traduce la respuesta', async () => {
    const fetchImpl = fakeFetch(() =>
      Promise.resolve(response(documentedPayload)),
    );

    const snapshot = await readProviderBudget({
      apiKey: 'sk-or-v1-prueba',
      baseUrl: `${baseUrl}/`,
      fetchImpl,
      now: () => new Date(CHECKED_AT),
    });

    expect(snapshot).toMatchObject({ status: 'warning', percentUsed: 75 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${baseUrl}/key`);
    expect(init.headers).toEqual({ Authorization: 'Bearer sk-or-v1-prueba' });
  });

  it('sin clave no llama al proveedor y se declara no aplicable', async () => {
    const fetchImpl = fakeFetch(() => Promise.resolve(response({})));

    const snapshot = await readProviderBudget({
      apiKey: null,
      baseUrl,
      fetchImpl,
      now: () => new Date(CHECKED_AT),
    });

    expect(snapshot.status).toBe('not_applicable');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('conserva el código HTTP para distinguir una clave inválida de una caída', async () => {
    const snapshot = await readProviderBudget({
      apiKey: 'sk-or-v1-prueba',
      baseUrl,
      fetchImpl: fakeFetch(() => Promise.resolve(response({}, false, 401))),
      now: () => new Date(CHECKED_AT),
    });

    expect(snapshot).toMatchObject({ status: 'unavailable', httpStatus: 401 });
  });

  it.each([
    ['una respuesta HTTP fallida', () => Promise.resolve(response({}, false))],
    [
      'un cuerpo que no es JSON',
      () =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.reject(new Error('no es JSON')),
        } as unknown as Response),
    ],
    ['un error de red', () => Promise.reject(new Error('ECONNRESET'))],
  ])('ante %s devuelve `unavailable` sin lanzar', async (_label, impl) => {
    const snapshot = await readProviderBudget({
      apiKey: 'sk-or-v1-prueba',
      baseUrl,
      fetchImpl: fakeFetch(impl),
      now: () => new Date(CHECKED_AT),
    });

    expect(snapshot.status).toBe('unavailable');
    expect(snapshot.checkedAt).toBe(CHECKED_AT);
  });

  it('no filtra la clave ni en el resultado ni en un fallo', async () => {
    const secret = 'sk-or-v1-NO-DEBE-SALIR';
    const snapshot = await readProviderBudget({
      apiKey: secret,
      baseUrl,
      fetchImpl: fakeFetch(() =>
        Promise.reject(new Error(`fallo con ${secret}`)),
      ),
      now: () => new Date(CHECKED_AT),
    });

    expect(JSON.stringify(snapshot)).not.toContain(secret);
  });
});
