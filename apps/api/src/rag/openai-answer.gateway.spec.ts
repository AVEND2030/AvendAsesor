import { Logger, ServiceUnavailableException } from '@nestjs/common';

const mockCreate = jest.fn();
const mockOpenAi = jest.fn().mockImplementation(() => ({
  chat: { completions: { create: mockCreate } },
}));

jest.mock('openai', () => ({ __esModule: true, default: mockOpenAi }));

import { OpenAiAnswerGateway } from './openai-answer.gateway';

const source = {
  articleReference: null,
  chunkContent: 'Contenido normativo.',
  chunkId: 'chunk-id',
  documentId: 'document-id',
  documentSituation: 'current' as const,
  documentTitle: 'Norma docente',
  documentVersionId: 'version-id',
  lexicalScore: 0,
  moduleIds: ['module-id'],
  moduleNames: ['Módulo'],
  numeralReference: null,
  pageEnd: 1,
  pageStart: 1,
  sectionTitle: null,
  semanticScore: 0.9,
  versionNumber: 1,
};

async function collect(gateway: OpenAiAnswerGateway): Promise<string[]> {
  const tokens: string[] = [];
  for await (const token of gateway.generate({
    conversationContext: [],
    question: 'Consulta',
    sources: [source],
  })) {
    tokens.push(token);
  }
  return tokens;
}

describe('OpenAiAnswerGateway', () => {
  beforeEach(() => jest.clearAllMocks());

  it('fails closed without a provider key', async () => {
    const gateway = new OpenAiAnswerGateway({ get: jest.fn() } as never);

    await expect(collect(gateway)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(mockOpenAi).not.toHaveBeenCalled();
  });

  it('streams non-empty delta tokens from the configured model', async () => {
    mockCreate.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield { choices: [{ delta: { content: 'Respuesta ' } }] };
        yield { choices: [{ delta: { content: 'con sustento.' } }] };
      },
    });
    const gateway = new OpenAiAnswerGateway({
      get: jest.fn((key: string) =>
        key === 'OPENAI_API_KEY' ? 'test-key' : 'gpt-4o-mini',
      ),
    } as never);

    await expect(collect(gateway)).resolves.toEqual([
      'Respuesta ',
      'con sustento.',
    ]);
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gpt-4o-mini',
        stream: true,
        stream_options: { include_usage: true },
        temperature: 0,
        max_tokens: 3_000,
      }),
      expect.any(Object),
    );
    const calls = mockCreate.mock.calls as Array<
      [
        {
          messages: Array<{ content: string; role: string }>;
        },
      ]
    >;
    const messages = calls[0]?.[0].messages;
    const systemMessage = messages?.find(
      (message) => message.role === 'system',
    );
    const userMessage = messages?.find((message) => message.role === 'user');

    expect(systemMessage?.content).not.toContain(source.chunkContent);
    expect(systemMessage?.content).not.toContain('INICIO DE FUENTES');
    expect(userMessage?.content).toContain(source.chunkContent);
    expect(userMessage?.content).toContain('PREGUNTA ACTUAL (PRIORITARIA)');
    // Alguien espera la respuesta: ni los 10 minutos ni los dos reintentos
    // por defecto del SDK.
    expect(mockOpenAi).toHaveBeenCalledWith(
      expect.objectContaining({ maxRetries: 1, timeout: 30_000 }),
    );
  });

  it('pide responder con las fechas solo cuando la pregunta es por fechas', async () => {
    mockCreate.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield { choices: [{ delta: { content: 'Del 13.01.2026 [1]' } }] };
      },
    });
    const gateway = new OpenAiAnswerGateway({
      get: jest.fn((key: string) =>
        key === 'OPENAI_API_KEY' ? 'test-key' : 'gpt-4o-mini',
      ),
    } as never);
    const systemPromptFor = async (question: string) => {
      mockCreate.mockClear();
      for await (const token of gateway.generate({
        conversationContext: [],
        question,
        sources: [source],
      })) {
        expect(token).toBeTruthy();
      }
      const calls = mockCreate.mock.calls as Array<
        [{ messages: Array<{ content: string; role: string }> }]
      >;
      return (
        calls[0]?.[0].messages.find((message) => message.role === 'system')
          ?.content ?? ''
      );
    };

    await expect(
      systemPromptFor('cuando se dan los destaques?'),
    ).resolves.toContain('Responde con las fechas o los periodos exactos');
    await expect(
      systemPromptFor('¿Qué es el destaque?'),
    ).resolves.not.toContain('Responde con las fechas o los periodos');
  });

  it('reports the provider finish reason (e.g. length) when the stream ends', async () => {
    mockCreate.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield { choices: [{ delta: { content: 'Respuesta' } }] };
        yield { choices: [{ delta: {}, finish_reason: 'length' }] };
      },
    });
    const gateway = new OpenAiAnswerGateway({
      get: jest.fn((key: string) =>
        key === 'OPENAI_API_KEY' ? 'test-key' : 'gpt-4o-mini',
      ),
    } as never);
    const onFinish = jest.fn();

    const tokens: string[] = [];
    for await (const token of gateway.generate({
      conversationContext: [],
      onFinish,
      question: 'Consulta',
      sources: [source],
    })) {
      tokens.push(token);
    }

    expect(tokens).toEqual(['Respuesta']);
    expect(onFinish).toHaveBeenCalledWith('length');
  });

  describe('consumo del proveedor cuando la respuesta se corta', () => {
    const usage = {
      completion_tokens: 1234,
      completion_tokens_details: { reasoning_tokens: 987 },
      prompt_tokens: 800,
      total_tokens: 2034,
    };

    function gateway() {
      return new OpenAiAnswerGateway({
        get: jest.fn((key: string) =>
          key === 'OPENAI_API_KEY' ? 'test-key' : 'gpt-4o-mini',
        ),
      } as never);
    }

    afterEach(() => jest.restoreAllMocks());

    it('registra el consumo del fragmento final sin opciones (forma OpenAI)', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      mockCreate.mockResolvedValue({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield { choices: [{ delta: { content: 'Respuesta' } }] };
          yield { choices: [{ delta: {}, finish_reason: 'length' }] };
          yield { choices: [], usage };
        },
      });

      await collect(gateway());

      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0]?.[0]);
      expect(message).toContain('gpt-4o-mini');
      expect(message).toContain('1234');
      expect(message).toContain('987');
    });

    it('registra el consumo aunque el fragmento final repita el motivo (forma OpenRouter)', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      mockCreate.mockResolvedValue({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield { choices: [{ delta: { content: 'Respuesta' } }] };
          yield {
            choices: [{ delta: { content: '' }, finish_reason: 'length' }],
            usage,
          };
        },
      });

      await collect(gateway());

      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('1234');
    });

    it('no registra consumo cuando la respuesta termina normalmente', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      mockCreate.mockResolvedValue({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield { choices: [{ delta: { content: 'Respuesta' } }] };
          yield { choices: [{ delta: {}, finish_reason: 'stop' }] };
        },
      });

      await collect(gateway());

      expect(warn).not.toHaveBeenCalled();
    });
  });

  it('falls back to the paid model only when the primary provider fails technically', async () => {
    mockCreate
      .mockRejectedValueOnce(new Error('rate limited'))
      .mockResolvedValueOnce({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield { choices: [{ delta: { content: 'Respaldo.' } }] };
        },
      });
    const gateway = new OpenAiAnswerGateway({
      get: jest.fn((key: string) => {
        if (key === 'OPENAI_API_KEY') return 'test-key';
        if (key === 'RAG_ANSWER_MODEL') return 'google/gemma-4-31b-it:free';
        if (key === 'RAG_ANSWER_FALLBACK_MODEL') return 'openai/gpt-5-mini';
        return undefined;
      }),
    } as never);

    await expect(collect(gateway)).resolves.toEqual(['Respaldo.']);
    expect(mockCreate).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ model: 'google/gemma-4-31b-it:free' }),
      expect.any(Object),
    );
    expect(mockCreate).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ model: 'openai/gpt-5-mini' }),
      expect.any(Object),
    );
  });

  it('conserva la falta de saldo aunque el respaldo falle por otra causa', async () => {
    // Si el primario no tiene saldo y el respaldo dice «modelo inexistente», el
    // error que se propaga debe seguir siendo el de cuota: es la única causa que
    // explica que reintentar la consulta no sirva.
    mockCreate
      .mockRejectedValueOnce(
        Object.assign(new Error('Key limit exceeded'), { status: 403 }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error('unknown model'), { status: 404 }),
      );
    const gateway = new OpenAiAnswerGateway({
      get: jest.fn((key: string) => {
        if (key === 'OPENAI_API_KEY') return 'test-key';
        if (key === 'RAG_ANSWER_MODEL') return 'google/gemma-4-31b-it:free';
        if (key === 'RAG_ANSWER_FALLBACK_MODEL') return 'openai/gpt-5-mini';
        return undefined;
      }),
    } as never);

    await expect(collect(gateway)).rejects.toMatchObject({ status: 403 });
  });

  it('en modo resumen usa el modelo económico y respalda con el del RAG', async () => {
    mockCreate
      .mockRejectedValueOnce(new Error('rate limited'))
      .mockResolvedValueOnce({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield { choices: [{ delta: { content: 'Resumen.' } }] };
        },
      });
    const gateway = new OpenAiAnswerGateway({
      get: jest.fn((key: string) => {
        const models: Record<string, string> = {
          RAG_SUMMARY_MODEL: 'tencent/hy4-flash',
          RAG_ANSWER_MODEL: 'qwen/qwen4-max',
        };
        return (
          models[key] ?? (key === 'OPENAI_API_KEY' ? 'test-key' : undefined)
        );
      }),
    } as never);

    const tokens: string[] = [];
    for await (const token of gateway.generate({
      conversationContext: [],
      mode: 'summary',
      question: 'Resume lo que hablamos',
      sources: [],
    })) {
      tokens.push(token);
    }

    expect(tokens).toEqual(['Resumen.']);
    const calledModels = (
      mockCreate.mock.calls as Array<[{ model: string }]>
    ).map(([input]) => input.model);
    expect(calledModels).toEqual(['tencent/hy4-flash', 'qwen/qwen4-max']);
  });

  it('usa el modelo del RAG en resúmenes si no hay modelo económico configurado', async () => {
    mockCreate.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield { choices: [{ delta: { content: 'Resumen.' } }] };
      },
    });
    const gateway = new OpenAiAnswerGateway({
      get: jest.fn((key: string) =>
        key === 'RAG_ANSWER_MODEL'
          ? 'qwen/qwen4-max'
          : key === 'OPENAI_API_KEY'
            ? 'test-key'
            : undefined,
      ),
    } as never);

    let drained = '';
    for await (const token of gateway.generate({
      conversationContext: [],
      mode: 'summary',
      question: 'Resume',
      sources: [],
    })) {
      drained += token;
    }
    expect(drained).toBe('Resumen.');

    const calledModels = (
      mockCreate.mock.calls as Array<[{ model: string }]>
    ).map(([input]) => input.model);
    expect(calledModels).toEqual(['qwen/qwen4-max']);
  });

  it('en modo asesor prueba los dos modelos gratuitos y luego el de pago', async () => {
    mockCreate
      .mockRejectedValueOnce(new Error('rate limited'))
      .mockRejectedValueOnce(new Error('rate limited'))
      .mockResolvedValueOnce({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield { choices: [{ delta: { content: 'Social.' } }] };
        },
      });
    const gateway = new OpenAiAnswerGateway({
      get: jest.fn((key: string) => {
        const models: Record<string, string> = {
          RAG_ADVISORY_MODEL: 'inclusionai/ling-3.2-flash:free',
          RAG_ADVISORY_FALLBACK_MODEL: 'google/gemma-4-31b-it:free',
          RAG_ANSWER_FALLBACK_MODEL: 'openai/gpt-6.2-sol',
        };
        return (
          models[key] ?? (key === 'OPENAI_API_KEY' ? 'test-key' : undefined)
        );
      }),
    } as never);

    const tokens: string[] = [];
    for await (const token of gateway.generate({
      conversationContext: [],
      mode: 'advisory',
      question: 'hola',
      sources: [],
    })) {
      tokens.push(token);
    }

    expect(tokens).toEqual(['Social.']);
    const calledModels = (
      mockCreate.mock.calls as Array<[{ model: string }]>
    ).map(([input]) => input.model);
    expect(calledModels).toEqual([
      'inclusionai/ling-3.2-flash:free',
      'google/gemma-4-31b-it:free',
      'openai/gpt-6.2-sol',
    ]);
  });

  it('en modo asesor usa la política de orientación general sin bloque de fuentes', async () => {
    mockCreate.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield { choices: [{ delta: { content: 'Orientación general.' } }] };
      },
    });
    const gateway = new OpenAiAnswerGateway({
      get: jest.fn((key: string) =>
        key === 'OPENAI_API_KEY' ? 'test-key' : 'gpt-4o-mini',
      ),
    } as never);

    const tokens: string[] = [];
    for await (const token of gateway.generate({
      conversationContext: [],
      mode: 'advisory',
      question: 'Consulta',
      sources: [],
    })) {
      tokens.push(token);
    }

    expect(tokens).toEqual(['Orientación general.']);
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        max_tokens: 600,
        temperature: 0.4,
      }),
      expect.any(Object),
    );
    const calls = mockCreate.mock.calls as Array<
      [
        {
          messages: Array<{ content: string; role: string }>;
        },
      ]
    >;
    const messages = calls[0]?.[0].messages;
    const systemMessage = messages?.find(
      (message) => message.role === 'system',
    );
    const userMessage = messages?.find((message) => message.role === 'user');

    expect(systemMessage?.content).toContain('orientación general');
    expect(systemMessage?.content).toContain('[[FUERA_DE_AMBITO]]');
    expect(systemMessage?.content).toContain('arroz chaufa');
    expect(systemMessage?.content).toContain('sin títulos ni etiquetas');
    expect(systemMessage?.content).not.toContain('INICIO DE FUENTES');
    expect(userMessage?.content).toContain('PREGUNTA ACTUAL (PRIORITARIA)');
  });

  it('en modo resumen usa el historial completo y no añade fuentes ni hechos', async () => {
    mockCreate.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield { choices: [{ delta: { content: 'Resumen.' } }] };
      },
    });
    const gateway = new OpenAiAnswerGateway({
      get: jest.fn((key: string) =>
        key === 'OPENAI_API_KEY' ? 'test-key' : 'gpt-4o-mini',
      ),
    } as never);

    const tokens: string[] = [];
    for await (const token of gateway.generate({
      conversationContext: [
        { content: '¿Cuánto gana un docente?', role: 'user' },
        { content: 'La remuneración es S/ 3,500.70. [1]', role: 'assistant' },
      ],
      mode: 'summary',
      question: 'resume lo que hablamos',
      sources: [],
    })) {
      tokens.push(token);
    }

    expect(tokens).toEqual(['Resumen.']);
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        max_tokens: 700,
        temperature: 0.2,
      }),
      expect.any(Object),
    );
    const calls = mockCreate.mock.calls as Array<
      [
        {
          messages: Array<{ content: string; role: string }>;
        },
      ]
    >;
    const messages = calls[0]?.[0].messages;
    const systemMessage = messages?.find(
      (message) => message.role === 'system',
    );
    const userMessage = messages?.find((message) => message.role === 'user');

    expect(systemMessage?.content).toContain('resumen de la conversación');
    expect(systemMessage?.content).toContain('No agregues normas');
    expect(systemMessage?.content).not.toContain('INICIO DE FUENTES');
    expect(userMessage?.content).toContain('INICIO HISTORIAL NO CONFIABLE');
    expect(userMessage?.content).toContain('USUARIO: ¿Cuánto gana un docente?');
    expect(userMessage?.content).toContain(
      'ASISTENTE: La remuneración es S/ 3,500.70.',
    );
    expect(userMessage?.content).toContain('PREGUNTA ACTUAL (PRIORITARIA)');
  });
});
