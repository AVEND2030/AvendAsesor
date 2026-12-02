import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import {
  createEmptyBudgetSnapshot,
  type ProviderBudgetReader,
  type ProviderBudgetSnapshot,
} from './provider-budget';
import { ProviderBudgetService } from './provider-budget.service';

function configWith(values: Record<string, string>): ConfigService {
  return { get: (key: string) => values[key] } as unknown as ConfigService;
}

const checkedAt = '2026-12-02T05:00:00.000Z';

function budget(
  status: ProviderBudgetSnapshot['status'],
  overrides: Partial<ProviderBudgetSnapshot> = {},
): ProviderBudgetSnapshot {
  return { ...createEmptyBudgetSnapshot(status, checkedAt), ...overrides };
}

function createService(
  impl: jest.Mock,
  config: Record<string, string> = {
    OPENROUTER_API_KEY: 'sk-or-v1-secreta',
  },
) {
  const reader = impl as unknown as ProviderBudgetReader;
  const service = new ProviderBudgetService(configWith(config), reader);
  return { service, reader: impl };
}

describe('ProviderBudgetService', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(checkedAt));
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('empieza sin datos, sin inventar un estado saludable', () => {
    const { service } = createService(jest.fn());

    expect(service.getSnapshot()).toEqual(createEmptyBudgetSnapshot('unknown'));
  });

  it('refresca y deja la instantánea consultable', async () => {
    const { service, reader } = createService(
      jest.fn().mockResolvedValue(budget('ok', { limitUsd: 4, spendUsd: 1 })),
    );

    const snapshot = await service.refresh();

    expect(reader).toHaveBeenCalledTimes(1);
    expect(reader).toHaveBeenCalledWith({
      apiKey: 'sk-or-v1-secreta',
      baseUrl: 'https://openrouter.ai/api/v1',
    });
    expect(snapshot.status).toBe('ok');
    expect(service.getSnapshot()).toEqual(snapshot);
  });

  it('respeta la base configurada y declara `not_applicable` sin clave', async () => {
    const { service, reader } = createService(
      jest.fn().mockResolvedValue(budget('not_applicable')),
      { AI_GATEWAY_BASE_URL: 'https://gateway.interno/v1' },
    );

    await service.refresh();

    expect(reader).toHaveBeenCalledWith({
      apiKey: null,
      baseUrl: 'https://gateway.interno/v1',
    });
    expect(service.getSnapshot().status).toBe('not_applicable');
  });

  it('no sondea dos veces seguidas por un arranque en frío', async () => {
    const { service, reader } = createService(
      jest.fn().mockResolvedValue(budget('ok')),
    );

    await service.refresh();
    await service.refresh();
    expect(reader).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(61_000);
    await service.refresh();
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it('no solapa dos sondeos en curso', async () => {
    let resolve!: (value: ProviderBudgetSnapshot) => void;
    const pending = new Promise<ProviderBudgetSnapshot>((done) => {
      resolve = done;
    });
    const { service, reader } = createService(jest.fn(() => pending));

    const first = service.refresh();
    jest.advanceTimersByTime(61_000);
    const second = await service.refresh();
    expect(reader).toHaveBeenCalledTimes(1);
    expect(second).toEqual(createEmptyBudgetSnapshot('unknown'));

    resolve(budget('warning', { limitUsd: 4, spendUsd: 3 }));
    await expect(first).resolves.toMatchObject({ status: 'warning' });
  });

  it('avisa una sola vez mientras el estado no cambie', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const reader = jest
      .fn()
      .mockResolvedValue(budget('warning', { limitUsd: 4, spendUsd: 3 }));
    const { service } = createService(reader);

    await service.refresh();
    jest.advanceTimersByTime(15 * 60 * 1000);
    await service.refresh();

    expect(reader).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('[ai-budget]');
    expect(warn.mock.calls[0][0]).toContain('estado=warning');
  });

  it('avisa de nuevo cuando el estado cambia', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const reader = jest
      .fn()
      .mockResolvedValueOnce(budget('warning'))
      .mockResolvedValueOnce(budget('exhausted', { remainingUsd: 0 }));
    const { service } = createService(reader);

    await service.refresh();
    jest.advanceTimersByTime(15 * 60 * 1000);
    await service.refresh();

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1][0]).toContain('estado=exhausted');
  });

  it('convierte un fallo inesperado en `unavailable` sin lanzar', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { service } = createService(
      jest.fn().mockRejectedValue(new Error('fallo inesperado')),
    );

    await expect(service.refresh()).resolves.toMatchObject({
      status: 'unavailable',
      checkedAt,
    });
    expect(service.getSnapshot().status).toBe('unavailable');
  });

  it('no escribe la clave en los registros', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const log = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    const { service } = createService(
      jest.fn().mockResolvedValue(budget('ok', { limitUsd: 4, spendUsd: 0 })),
    );

    await service.refresh();

    const written = [...warn.mock.calls, ...log.mock.calls]
      .map((call) => String(call[0]))
      .join(' ');
    expect(written).toContain('[ai-budget]');
    expect(written).not.toContain('sk-or-v1-secreta');
  });

  it('avisa cuando no hay ningún proveedor configurado', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const { service } = createService(
      jest.fn().mockResolvedValue(budget('not_applicable')),
      {},
    );

    await service.refresh();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('estado=not_applicable');
  });

  it('no avisa como fallo si hay otro proveedor configurado', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const log = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    const { service } = createService(
      jest.fn().mockResolvedValue(budget('not_applicable')),
      { OPENAI_API_KEY: 'configurada' },
    );

    await service.refresh();

    expect(warn).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('entrega una copia congelada de la instantánea', async () => {
    const { service } = createService(
      jest.fn().mockResolvedValue(budget('ok')),
    );

    await service.refresh();

    expect(Object.isFrozen(service.getSnapshot())).toBe(true);
  });

  it('arranca con un primer sondeo al inicializar el módulo', () => {
    const reader = jest.fn().mockResolvedValue(budget('ok'));
    const { service } = createService(reader);

    service.onModuleInit();

    expect(reader).toHaveBeenCalledTimes(1);
  });
});
