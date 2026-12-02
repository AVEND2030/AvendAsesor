import { ServiceUnavailableException } from '@nestjs/common';
import type { Response } from 'express';
import { ChatController } from './chat.controller';
import type { ChatService } from './chat.service';

describe('ChatController', () => {
  const service = {
    createCatalogDocumentDownloadUrl: jest.fn(),
    createSourceDownloadUrl: jest.fn(),
    deleteConversation: jest.fn(),
    getConversation: jest.fn(),
    listConversations: jest.fn(),
    listModules: jest.fn(),
    listUpdates: jest.fn(),
    prepareModuleContext: jest.fn(),
    recordTechnicalFailure: jest.fn(),
    stream: jest.fn(),
  };
  const controller = new ChatController(service as unknown as ChatService);
  const authorization = {
    email: 'docente@example.com',
    emailConfirmedAt: '2026-08-22T00:00:00.000Z',
    role: 'docente' as const,
    userId: '4c8b56af-6d0c-4fef-881e-7c00907540dd',
  };

  beforeEach(() => jest.clearAllMocks());

  it('delegates the read endpoints with the authenticated caller', async () => {
    service.listModules.mockResolvedValue([]);
    service.listConversations.mockResolvedValue({
      items: [],
      nextCursor: null,
    });
    service.getConversation.mockResolvedValue({ messages: [] });
    service.deleteConversation.mockResolvedValue({
      deletedAt: '2026-08-23T00:00:00.000Z',
      id: '4c8b56af-6d0c-4fef-881e-7c00907540dd',
    });
    service.createSourceDownloadUrl.mockResolvedValue({
      expiresAt: '2026-08-23T00:01:00.000Z',
      sourceId: '5c8b56af-6d0c-4fef-881e-7c00907540dd',
      url: 'https://storage.example/signed',
    });
    service.createCatalogDocumentDownloadUrl.mockResolvedValue({
      expiresAt: '2026-10-05T20:01:00.000Z',
      url: 'https://storage.example/catalog-signed',
      versionId: '6c8b56af-6d0c-4fef-881e-7c00907540dd',
    });

    await expect(controller.listModules()).resolves.toEqual([]);
    service.listUpdates.mockResolvedValue([]);
    await expect(controller.listUpdates(authorization)).resolves.toEqual([]);
    expect(service.listUpdates).toHaveBeenCalledWith(authorization);
    service.prepareModuleContext.mockResolvedValue(undefined);
    await expect(
      controller.prepareModuleContext('4c8b56af-6d0c-4fef-881e-7c00907540dd'),
    ).resolves.toBeUndefined();
    expect(service.prepareModuleContext).toHaveBeenCalledWith(
      '4c8b56af-6d0c-4fef-881e-7c00907540dd',
    );
    await expect(
      controller.listConversations({ limit: 10 }, authorization),
    ).resolves.toEqual({ items: [], nextCursor: null });
    await expect(
      controller.getConversation(
        '4c8b56af-6d0c-4fef-881e-7c00907540dd',
        authorization,
      ),
    ).resolves.toEqual({ messages: [] });
    await expect(
      controller.deleteConversation(
        '4c8b56af-6d0c-4fef-881e-7c00907540dd',
        authorization,
      ),
    ).resolves.toEqual({
      deletedAt: '2026-08-23T00:00:00.000Z',
      id: '4c8b56af-6d0c-4fef-881e-7c00907540dd',
    });
    await expect(
      controller.createSourceDownloadUrl(
        '5c8b56af-6d0c-4fef-881e-7c00907540dd',
        {},
        authorization,
      ),
    ).resolves.toEqual({
      expiresAt: '2026-08-23T00:01:00.000Z',
      sourceId: '5c8b56af-6d0c-4fef-881e-7c00907540dd',
      url: 'https://storage.example/signed',
    });
    expect(service.createSourceDownloadUrl).toHaveBeenCalledWith(
      '5c8b56af-6d0c-4fef-881e-7c00907540dd',
      authorization,
      'inline',
    );
    await expect(
      controller.createCatalogDocumentDownloadUrl(
        '6c8b56af-6d0c-4fef-881e-7c00907540dd',
        authorization,
      ),
    ).resolves.toEqual({
      expiresAt: '2026-10-05T20:01:00.000Z',
      url: 'https://storage.example/catalog-signed',
      versionId: '6c8b56af-6d0c-4fef-881e-7c00907540dd',
    });
    expect(service.createCatalogDocumentDownloadUrl).toHaveBeenCalledWith(
      '6c8b56af-6d0c-4fef-881e-7c00907540dd',
      authorization,
    );
  });

  it('serializes streaming events as SSE without exposing thrown details', async () => {
    service.stream.mockReturnValue({
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield {
          data: { conversationId: 'conversation-id' },
          type: 'conversation',
        };
        throw new Error('provider secret detail');
      },
    });
    const writes: string[] = [];
    const end = jest.fn();
    const response = {
      end,
      flushHeaders: jest.fn(),
      once: jest.fn(),
      removeListener: jest.fn(),
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      writableEnded: false,
      write: jest.fn((value: string) => writes.push(value)),
    } as unknown as Response;
    await controller.stream({ question: 'Consulta' }, authorization, response);

    expect(writes).toEqual([
      'event: conversation\ndata: {"conversationId":"conversation-id"}\n\n',
      'event: error\ndata: {"code":"CHAT_STREAM_FAILED"}\n\n',
    ]);
    expect(end).toHaveBeenCalled();
  });

  it('el 403 de cuota llega limpio: dos eventos, sin trazas y con el stream cerrado', async () => {
    // Simulación local del camino de degradación con el proveedor mockeado: el
    // límite de la clave agotado llega *en mitad del stream*, cuando el SDK ya
    // abrió la respuesta y el error solo trae el cuerpo. La interfaz debe
    // recibir un aviso propio y nada del proveedor.
    const providerError = Object.assign(
      new Error(
        'Key limit exceeded. Add credits at https://openrouter.ai/settings/credits',
      ),
      {
        error: {
          code: 403,
          message:
            'Key limit exceeded. Add credits at https://openrouter.ai/settings/credits',
        },
        name: 'APIError',
        stack:
          'APIError: Key limit exceeded\n    at OpenAI.makeRequest (/srv/node_modules/openai/index.js:1:1)',
      },
    );
    service.stream.mockReturnValue({
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield {
          data: {
            conversationId: 'conversation-id',
            userMessageId: 'user-message-id',
          },
          type: 'conversation',
        };
        throw providerError;
      },
    });
    const writes: string[] = [];
    const end = jest.fn();
    const response = {
      end,
      flushHeaders: jest.fn(),
      once: jest.fn(),
      removeListener: jest.fn(),
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      writableEnded: false,
      write: jest.fn((value: string) => writes.push(value)),
    } as unknown as Response;

    await controller.stream({ question: 'Consulta' }, authorization, response);

    // El turno conserva su evento y el aviso reemplaza a la respuesta: dos
    // eventos, ni uno más. Un tercer evento intermedio sería una fuga.
    expect(writes).toEqual([
      'event: conversation\ndata: {"conversationId":"conversation-id","userMessageId":"user-message-id"}\n\n',
      'event: error\ndata: {"code":"CHAT_AI_UNAVAILABLE"}\n\n',
    ]);
    // Nada del proveedor viaja al navegador: ni el texto, ni la URL, ni la traza.
    const payload = writes.join('');
    expect(payload).not.toContain('Key limit exceeded');
    expect(payload).not.toContain('openrouter.ai');
    expect(payload).not.toContain('node_modules');
    expect(payload).not.toContain('APIError');
    // El stream se cierra solo y la petición no lanza: el cliente recibe el
    // aviso en lugar de un error de red.
    expect(end).toHaveBeenCalledTimes(1);
    expect(service.recordTechnicalFailure).toHaveBeenCalledWith(
      {
        conversationId: 'conversation-id',
        errorCode: 'AI_PROVIDER_FORBIDDEN',
        userMessageId: 'user-message-id',
      },
      authorization,
    );
  });

  it('registra la causa del proveedor y avisa a la persona que faltó saldo', async () => {
    service.stream.mockReturnValue({
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield {
          data: {
            conversationId: 'conversation-id',
            userMessageId: 'user-message-id',
          },
          type: 'conversation',
        };
        throw Object.assign(new Error('Insufficient credits'), { status: 402 });
      },
    });
    const writes: string[] = [];
    const response = {
      end: jest.fn(),
      flushHeaders: jest.fn(),
      once: jest.fn(),
      removeListener: jest.fn(),
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      writableEnded: false,
      write: jest.fn((value: string) => writes.push(value)),
    } as unknown as Response;

    await controller.stream({ question: 'Consulta' }, authorization, response);

    expect(service.recordTechnicalFailure).toHaveBeenCalledWith(
      {
        conversationId: 'conversation-id',
        errorCode: 'AI_PROVIDER_CREDITS',
        userMessageId: 'user-message-id',
      },
      authorization,
    );
    expect(writes.at(-1)).toBe(
      'event: error\ndata: {"code":"CHAT_AI_UNAVAILABLE"}\n\n',
    );
  });

  it('registra la falta de configuración del gateway de IA', async () => {
    service.stream.mockReturnValue({
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield {
          data: {
            conversationId: 'conversation-id',
            userMessageId: 'user-message-id',
          },
          type: 'conversation',
        };
        throw new ServiceUnavailableException(
          'The AI gateway is not configured.',
        );
      },
    });
    const response = {
      end: jest.fn(),
      flushHeaders: jest.fn(),
      once: jest.fn(),
      removeListener: jest.fn(),
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      writableEnded: false,
      write: jest.fn(),
    } as unknown as Response;

    await controller.stream({ question: 'Consulta' }, authorization, response);

    expect(service.recordTechnicalFailure).toHaveBeenCalledWith(
      {
        conversationId: 'conversation-id',
        errorCode: 'AI_GATEWAY_NOT_CONFIGURED',
        userMessageId: 'user-message-id',
      },
      authorization,
    );
  });

  it('stops writing immediately when the client disconnects', async () => {
    service.stream.mockReturnValue({
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield {
          data: { conversationId: 'conversation-id' },
          type: 'conversation',
        };
      },
    });
    const writes: string[] = [];
    const end = jest.fn();
    const response = {
      end,
      flushHeaders: jest.fn(),
      once: jest.fn((_event: string, callback: () => void) => callback()),
      removeListener: jest.fn(),
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      writableEnded: false,
      write: jest.fn((value: string) => writes.push(value)),
    } as unknown as Response;

    await controller.stream({ question: 'Consulta' }, authorization, response);

    expect(writes).toEqual([]);
    expect(end).toHaveBeenCalled();
  });
});
