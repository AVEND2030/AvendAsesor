import { HealthService } from './health.service';
import { ServiceUnavailableException } from '@nestjs/common';
import type { RagReadinessService } from '../rag-admin/rag-readiness.service';

function ragReadiness(ready: boolean): RagReadinessService {
  return {
    getReadiness: jest.fn().mockResolvedValue({ ready }),
  } as unknown as RagReadinessService;
}

describe('HealthService', () => {
  it('keeps liveness independent from external RAG dependencies', () => {
    const service = new HealthService(ragReadiness(false));

    expect(service.getStatus()).toEqual({
      service: 'avend-asesor-api',
      status: 'ok',
    });
  });

  it('reports ready only when functional RAG is ready', async () => {
    const service = new HealthService(ragReadiness(true));

    await expect(service.getReadiness()).resolves.toEqual({
      service: 'avend-asesor-api',
      status: 'ready',
    });
  });

  // El monitor externo de disponibilidad solo distingue «servicio útil» de
  // «servicio degradado» por el código HTTP y el cuerpo. Si alguien devolviera
  // 200 con un estado degradado, la alerta quedaría muda: se fija el contrato.
  it('reports readiness failures as HTTP 503 with an operator-safe body', async () => {
    const service = new HealthService(ragReadiness(false));

    const failure = await service.getReadiness().then(
      () => null,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(ServiceUnavailableException);
    const exception = failure as ServiceUnavailableException;
    expect(exception.getStatus()).toBe(503);
    expect(exception.getResponse()).toEqual({
      message: 'Service dependencies are unavailable.',
      error: 'Service Unavailable',
      statusCode: 503,
    });
  });

  it.each([
    ['Supabase is unavailable', false],
    ['RAG is not functionally ready', false],
  ])('fails closed when %s', async (_label, ragReady) => {
    const service = new HealthService(ragReadiness(ragReady));

    await expect(service.getReadiness()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});
