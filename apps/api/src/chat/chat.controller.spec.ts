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

  describe('degradación con el proveedor sin saldo', () => {
    // El límite de la clave agotado llega *en mitad del stream*: el SDK ya abrió
    // la respuesta y el error solo trae el cuerpo (`status` ausente, `code` 403
    // dentro de `error`). Es la forma real del fallo, no una inventada.
    const CONVERSATION_ID = '4d1a0a4e-0d4a-4a3e-9f3b-0d1a2c3b4e5f';
    const USER_MESSAGE_ID = '5e2b1b5f-1e5b-4b4f-a04c-1e2b3d4c5f60';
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
    const turno = {
      data: { conversationId: CONVERSATION_ID, userMessageId: USER_MESSAGE_ID },
      type: 'conversation',
    };
    const conversationFrame = `event: conversation\ndata: {"conversationId":"${CONVERSATION_ID}","userMessageId":"${USER_MESSAGE_ID}"}\n\n`;

    /** Doble de `Response` que guarda lo escrito y permite simular el cierre. */
    function responseMock() {
      const writes: string[] = [];
      let closeHandler: (() => void) | undefined;
      const raw = {
        end: jest.fn(),
        flushHeaders: jest.fn(),
        once: jest.fn((event: string, handler: () => void) => {
          if (event === 'close') closeHandler = handler;
        }),
        // Dejar de escuchar tiene que tener efecto: si el espía no invalida el
        // handler, una baja prematura pasaría inadvertida.
        removeListener: jest.fn((event: string, handler: () => void) => {
          if (event === 'close' && handler === closeHandler) {
            closeHandler = undefined;
          }
        }),
        setHeader: jest.fn(),
        status: jest.fn().mockReturnThis(),
        writableEnded: false,
        write: jest.fn((value: string) => writes.push(value)),
      };
      return {
        close: () => closeHandler?.(),
        raw,
        response: raw as unknown as Response,
        writes,
      };
    }

    it('avisa con el código de interfaz y registra el código técnico del proveedor', async () => {
      service.stream.mockReturnValue({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield turno;
          throw providerError;
        },
      });
      const mock = responseMock();

      await controller.stream(
        { question: 'Consulta' },
        authorization,
        mock.response,
      );

      // El turno conserva su evento y el aviso reemplaza a la respuesta. La
      // igualdad exacta implica que nada del proveedor (texto, URL, traza)
      // viaja al navegador: no hace falta enumerar cada cadena prohibida.
      expect(mock.writes).toEqual([
        conversationFrame,
        'event: error\ndata: {"code":"CHAT_AI_UNAVAILABLE"}\n\n',
      ]);
      expect(mock.raw.end).toHaveBeenCalledTimes(1);
      // Lo que ve la persona y lo que se registra son decisiones distintas: la
      // interfaz solo necesita saber si puede reintentar.
      expect(service.recordTechnicalFailure).toHaveBeenCalledWith(
        {
          conversationId: CONVERSATION_ID,
          errorCode: 'AI_PROVIDER_FORBIDDEN',
          userMessageId: USER_MESSAGE_ID,
        },
        authorization,
      );
    });

    it('si el cliente cierra en mitad del stream, el fallo no se escribe ni se registra', async () => {
      const mock = responseMock();
      service.stream.mockReturnValue({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield turno;
          // La persona cerró la pestaña mientras el proveedor respondía.
          mock.close();
          throw providerError;
        },
      });

      await controller.stream(
        { question: 'Consulta' },
        authorization,
        mock.response,
      );

      // Solo queda el turno, ya escrito antes del cierre: escribir el aviso en
      // un socket cerrado no llega a nadie y registrar el fallo ensuciaría la
      // calidad de un turno que nadie está mirando.
      expect(mock.writes).toEqual([conversationFrame]);
      expect(service.recordTechnicalFailure).not.toHaveBeenCalled();
      // El cierre se escucha una vez y se deja de escuchar al terminar.
      expect(mock.raw.once).toHaveBeenCalledWith('close', expect.any(Function));
      expect(mock.raw.removeListener).toHaveBeenCalledWith(
        'close',
        expect.any(Function),
      );
    });

    it('un cierre tardío no aborta una respuesta que ya terminó', async () => {
      const mock = responseMock();
      service.stream.mockReturnValue({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield turno;
          // La respuesta ya se había cerrado cuando llega el 'close'.
          mock.raw.writableEnded = true;
          mock.close();
          yield { data: { text: 'texto' }, type: 'token' };
        },
      });

      await controller.stream(
        { question: 'Consulta' },
        authorization,
        mock.response,
      );

      expect(mock.writes).toHaveLength(2);
      expect(mock.writes[1]).toBe('event: token\ndata: {"text":"texto"}\n\n');
      // Repetir `end()` sobre una respuesta ya cerrada es un no-op en Node, pero
      // cerrar dos veces delata que la guarda de `writableEnded` se perdió.
      expect(mock.raw.end).not.toHaveBeenCalled();
    });

    it('declara el transporte SSE antes del primer evento', async () => {
      const mock = responseMock();
      service.stream.mockReturnValue({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield { data: { text: 'texto' }, type: 'token' };
        },
      });

      await controller.stream(
        { question: 'Consulta' },
        authorization,
        mock.response,
      );

      expect(mock.raw.status).toHaveBeenCalledWith(200);
      expect(mock.raw.setHeader).toHaveBeenCalledWith(
        'Content-Type',
        'text/event-stream; charset=utf-8',
      );
      expect(mock.raw.setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        'no-cache, no-transform',
      );
      expect(mock.raw.setHeader).toHaveBeenCalledWith(
        'X-Accel-Buffering',
        'no',
      );
      expect(mock.raw.setHeader).toHaveBeenCalledWith(
        'Connection',
        'keep-alive',
      );
      // Las cabeceras se envían antes de escribir: el orden es parte del
      // contrato SSE, no un detalle.
      expect(mock.writes).toHaveLength(1);
      expect(mock.raw.flushHeaders.mock.invocationCallOrder[0]).toBeLessThan(
        mock.raw.write.mock.invocationCallOrder[0],
      );
    });

    it('una cola de calidad caída no convierte el aviso en una excepción', async () => {
      service.recordTechnicalFailure.mockRejectedValueOnce(
        new Error('cola de calidad no disponible'),
      );
      service.stream.mockReturnValue({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield turno;
          throw providerError;
        },
      });
      const mock = responseMock();

      await expect(
        controller.stream(
          { question: 'Consulta' },
          authorization,
          mock.response,
        ),
      ).resolves.toBeUndefined();

      // El registro es para seguimiento: si falla, la persona igual recibe el
      // aviso. Sin el try/catch interno el error saldría con cabeceras enviadas.
      expect(mock.writes).toEqual([
        conversationFrame,
        'event: error\ndata: {"code":"CHAT_AI_UNAVAILABLE"}\n\n',
      ]);
    });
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
