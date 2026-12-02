import {
  BUDGET_WARNING_RATIO,
  classifyProviderBudget,
  createEmptyBudgetSnapshot,
  parseProviderBudget,
  readProviderBudget,
} from './provider-budget';

const CHECKED_AT = '2026-12-02T05:00:00.000Z';

/** Respuesta con la forma que documenta el proveedor (`GET /key`). */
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
    ['sin gasto', 4, 0, 'ok'],
    ['por debajo del aviso', 4, 1, 'ok'],
    ['justo al 70 %', 4, 2.8, 'warning'],
    ['un céntimo antes del 70 %', 4, 2.79, 'ok'],
    ['por encima del aviso', 4, 3.5, 'warning'],
    ['tope consumido', 4, 4, 'exhausted'],
    ['gasto por encima del tope', 4, 5, 'exhausted'],
    ['sin tope informado', null, 1, 'unknown'],
    ['tope cero', 0, 0, 'unknown'],
    ['tope negativo', -1, 0, 'unknown'],
    ['tope no finito', Number.NaN, 1, 'unknown'],
    ['gasto no finito', 4, Number.NaN, 'unknown'],
    ['gasto negativo', 4, -1, 'unknown'],
    ['sin gasto informado', 4, null, 'unknown'],
  ] as const)('clasifica %s', (_label, limitUsd, spendUsd, expected) => {
    expect(classifyProviderBudget(limitUsd, spendUsd)).toBe(expected);
  });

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

  it('acepta una ventana semanal sin reinicio informado', () => {
    const snapshot = parseProviderBudget(
      { data: { limit: 4, limit_remaining: 0.4, limit_reset: 'weekly' } },
      CHECKED_AT,
    );

    expect(snapshot).toMatchObject({
      status: 'warning',
      resetsAt: null,
      percentUsed: 90,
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

  function response(payload: unknown, ok = true): Response {
    return {
      ok,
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

  it.each([
    ['una respuesta HTTP fallida', () => Promise.resolve(response({}, false))],
    [
      'un cuerpo que no es JSON',
      () =>
        Promise.resolve({
          ok: true,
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
