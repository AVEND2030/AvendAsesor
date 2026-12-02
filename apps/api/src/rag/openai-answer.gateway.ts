import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type OpenAI from 'openai';
import {
  INTERACTIVE_AI_LIMITS,
  createAiGatewayClient,
} from '../config/ai-gateway';
import type { AnswerGateway, AnswerGatewayInput } from './answer.gateway';
import { clientStreamErrorCode } from './ai-provider-failure';
import { asksForDates } from './dated-evidence';
import { isLegalModuleName, isLegalQuestion } from './legal-retrieval';
import {
  buildAdvisorySystemPrompt,
  buildAdvisoryUserPrompt,
  buildEvidenceSystemPrompt,
  buildEvidenceUserPrompt,
  buildSummarySystemPrompt,
  buildSummaryUserPrompt,
} from './prompt.builder';
import {
  MAX_RAG_ADVISORY_TOKENS,
  MAX_RAG_ANSWER_TOKENS,
  MAX_RAG_SUMMARY_TOKENS,
} from './rag.constants';

@Injectable()
export class OpenAiAnswerGateway implements AnswerGateway {
  private readonly logger = new Logger(OpenAiAnswerGateway.name);

  constructor(private readonly configService: ConfigService) {}

  async *generate(input: AnswerGatewayInput): AsyncIterable<string> {
    const client = createAiGatewayClient(
      this.configService,
      INTERACTIVE_AI_LIMITS,
    );
    const advisory = input.mode === 'advisory';
    const summary = input.mode === 'summary';
    const primaryModel =
      (summary
        ? (this.configService.get<string>('RAG_SUMMARY_MODEL') ??
          this.configService.get<string>('RAG_ANSWER_MODEL'))
        : this.configService.get<string>(
            advisory ? 'RAG_ADVISORY_MODEL' : 'RAG_ANSWER_MODEL',
          )) ?? 'gpt-4o-mini';
    // La conversación social usa modelos gratuitos y, si ambos fallan, el
    // modelo pagado de respaldo: así un saludo no se cae por el límite del
    // proveedor gratuito. Los resúmenes usan un modelo económico con respaldo
    // al modelo del RAG. Este último mantiene su par pagado principal/respaldo.
    const configuredFallbacks = summary
      ? [this.configService.get<string>('RAG_ANSWER_MODEL')]
      : advisory
        ? [
            this.configService.get<string>('RAG_ADVISORY_FALLBACK_MODEL'),
            this.configService.get<string>('RAG_ANSWER_FALLBACK_MODEL'),
          ]
        : [this.configService.get<string>('RAG_ANSWER_FALLBACK_MODEL')];
    const models = [
      primaryModel,
      ...new Set(
        configuredFallbacks.filter(
          (candidate): candidate is string =>
            Boolean(candidate) && candidate !== primaryModel,
        ),
      ),
    ];

    let stream:
      Awaited<ReturnType<OpenAiAnswerGateway['createStream']>> | undefined;
    let usedModel: string | null = null;
    let lastError: unknown;
    // La falta de saldo no se descarta aunque el último modelo de respaldo falle
    // por otra causa: es la única que explica que reintentar no sirva de nada.
    let budgetError: unknown;
    for (const model of models) {
      try {
        stream = await this.createStream(client, input, model);
        usedModel = model;
        break;
      } catch (error) {
        // Fallback SOLO ante error técnico del proveedor (límite, caída o
        // modelo inválido), nunca por falta de evidencia o ambigüedad, y nunca
        // después de abortar. Los tokens solo se emiten cuando un stream abre.
        if (input.abortSignal?.aborted) throw error;
        if (
          !budgetError &&
          clientStreamErrorCode(error) === 'CHAT_AI_UNAVAILABLE'
        ) {
          budgetError = error;
        }
        lastError = error;
      }
    }
    if (!stream) throw budgetError ?? lastError;

    let finishReason: string | null = null;
    let usage: OpenAI.CompletionUsage | null = null;
    for await (const part of stream) {
      const choice = part.choices?.[0];
      const token = choice?.delta.content;
      // 'length' no se pierde si un fragmento posterior repite otro motivo: es
      // el que explica una respuesta incompleta.
      if (choice?.finish_reason) {
        finishReason =
          finishReason === 'length' ? 'length' : choice.finish_reason;
      }
      // El fragmento de cierre llega sin contenido y trae el consumo real.
      if (part.usage) usage = part.usage;

      if (token) {
        yield token;
      }
    }
    if (finishReason === 'length') {
      // Deja rastro de por qué se agotó el presupuesto: sin esto no se puede
      // distinguir generación oculta de un corte del proveedor.
      this.logger.warn(
        `Respuesta truncada por longitud (modelo ${usedModel}): ${
          usage ? JSON.stringify(usage) : 'consumo no informado'
        }`,
      );
    }
    input.onFinish?.(finishReason);
  }

  private createStream(
    client: OpenAI,
    input: AnswerGatewayInput,
    model: string,
  ) {
    const mode = input.mode ?? 'grounded';
    const systemPrompt =
      input.systemPromptOverride ??
      (mode === 'summary'
        ? buildSummarySystemPrompt()
        : mode === 'advisory'
          ? buildAdvisorySystemPrompt()
          : buildEvidenceSystemPrompt({
              asksForDates: asksForDates(input.question),
              asksForLegalQuestion:
                isLegalQuestion(input.question) &&
                isLegalModuleName(input.selectedModuleName),
            }));
    const userPrompt =
      mode === 'summary'
        ? buildSummaryUserPrompt(input.question, input.conversationContext)
        : mode === 'advisory'
          ? buildAdvisoryUserPrompt(input.question, input.conversationContext)
          : buildEvidenceUserPrompt(
              input.question,
              input.conversationContext,
              input.sources,
              input.topicContext,
            );
    return client.chat.completions.create(
      {
        messages: [
          {
            content: systemPrompt,
            role: 'system',
          },
          {
            content: userPrompt,
            role: 'user',
          },
        ],
        model,
        stream: true,
        // El cierre del stream trae el consumo real; se necesita para saber por
        // qué se agotó el presupuesto cuando `finish_reason` es 'length'.
        stream_options: { include_usage: true },
        temperature: mode === 'grounded' ? 0 : mode === 'summary' ? 0.2 : 0.4,
        max_tokens:
          mode === 'summary'
            ? MAX_RAG_SUMMARY_TOKENS
            : mode === 'advisory'
              ? MAX_RAG_ADVISORY_TOKENS
              : MAX_RAG_ANSWER_TOKENS,
      },
      { signal: input.abortSignal },
    );
  }
}
