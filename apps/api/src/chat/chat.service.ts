import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ChatCatalogService,
  fallbackSuggestions,
  overviewMessage,
} from './catalog/chat-catalog.service';
import type { AvailableDocument } from './catalog/chat-catalog.types';
import { detectOverviewRequest, matchTopicModule } from './catalog/topic-match';
import {
  needsTurnAntecedent,
  suppliesTurnDetail,
  TurnInterpreter,
} from './turn-interpreter';
import type { AuthorizationContext } from '../authorization';
import { FaqMemoryService } from '../learning/faq-memory.service';
import type { AnswerGateway } from '../rag/answer.gateway';
import type { InternalTopicContext } from '../rag/topic-context';
import { unsupportedTableRows } from '../rag/answer-tables';
import { CitationGroupNormalizer } from '../rag/citation-format';
import { NoSupportMarkerFilter } from '../rag/no-support-marker';
import { noIdentifiedChangesMessage } from '../rag/document-status';
import { causalClarificationFor } from '../rag/process-clarification';
import { recoverDomainQuery } from '../rag/query-normalization';
import {
  hasUnsupportedAdministrativeInference,
  needsAdministrativeAnswerSafety,
  verifiedMedicalLeaveAnswer,
} from '../rag/administrative-answer-safety';
import { isMedicalLeaveQuestion } from '../rag/administrative-retrieval';
import { resolveMedicalLeaveApplicability } from '../rag/medical-leave-applicability';
import { exactDocumentReferencesIn } from '../rag/legal-reference';
import { formatSalaryBulletsAsTable } from '../rag/salary-table-format';
import { buildExtractiveSalaryAnswer } from '../rag/salary-extractive-answer';
import { buildTeachingHoursDecisionAnswer } from '../rag/teaching-hours-answer';
import {
  isTeacherRequirementsQuestion,
  requirementsClarificationFor,
} from '../rag/teacher-requirements-retrieval';
import { isRemovalQuestion } from '../rag/removal-retrieval';
import {
  verifiedRemovalAnswer,
  verifiedTeacherRequirementsAnswer,
} from '../rag/verified-coverage-answer';
import {
  reviewedAdministrativeAnswer,
  reviewedAdministrativeContext,
} from '../rag/reviewed-administrative-evidence';
import {
  isAscensoRemunerationQuestion,
  isPayrollReviewQuestion,
  isRuralAllocationQuestion,
  isRuralPadronQuestion,
} from '../rag/remuneration-retrieval';
import {
  assessSalaryAnswerCoverage,
  hasAmount,
  hasGeneralSalaryEvidence,
  hasPersonalSalaryContext,
  hasSalaryPanoramaEvidence,
  isBroadSalaryQuestion,
  salaryClarificationFor,
  salaryQuestionProfile,
  salaryRowMismatch,
  withInheritedSalaryFactors,
} from '../rag/salary-applicability';
import { hasStrongDomainSignal, hasTopicTerm } from '../rag/domain-lexicon';
import {
  MAX_CHAT_CONTEXT_CHARS,
  MAX_CHAT_CONTEXT_MESSAGES,
  MAX_CONTEXT_MESSAGE_CHARS,
  MAX_RAG_ADVISORY_CHARS,
  MAX_RAG_ANSWER_CHARS,
  MAX_RAG_SUMMARY_CHARS,
  RAG_DEFAULT_MATCH_THRESHOLD,
  RAG_NO_EVIDENCE_MESSAGE,
  RAG_TOPIC_CLARIFICATION_MESSAGE,
  RAG_TRUNCATION_NOTE,
} from '../rag/rag.constants';
import {
  detectRetrievalScope,
  inheritedFactorQuestions,
  RagService,
  resolveDetectedSubmodule,
  type ResolvedModule,
} from '../rag/rag.service';
import { RAG_ANSWER_GATEWAY } from '../rag/rag.tokens';
import {
  isLegalModuleName,
  isLegalQuestion,
  legalTopic,
  requestsMagisterialRightsOrDuties,
} from '../rag/legal-retrieval';
import type { RetrievalScope, RetrievedChunk } from '../rag/retrieval.gateway';
import {
  CITATION_GROUP,
  citedIndexes,
  citesAnySource,
  withoutCitations,
} from '../rag/citations';
import { placeBlockCitations } from '../rag/block-citations';
import { cleanTruncatedAnswer } from '../rag/truncated-answer';
import {
  LIST_ITEM_LINE,
  assessClaimSupport,
  claimNumbersAppearInSources,
  omitsCitedContinuation,
  omitsCitedQualification,
  sourceSupportsClaim,
  startsWithQualification,
} from '../rag/claim-support';
import {
  SUPABASE_CHAT_GATEWAY,
  SUPABASE_TEACHER_UPDATES_GATEWAY,
} from '../supabase/supabase.constants';
import {
  TEACHER_UPDATES_WINDOW_DAYS,
  type ResolvedConsultation,
  type TeacherUpdatesGateway,
} from './teacher-updates.types';
import type {
  ActiveChatModule,
  ChatCitationInput,
  ChatContextMessage,
  ChatConversationContext,
  ChatConversationSummary,
  ChatCatalogDocumentDownload,
  ChatHistoryGateway,
  ChatSourceDownload,
  DeletedChatConversation,
} from './chat-history.gateway';
import { jornadaClarificationExplanation } from './clarification-explanation';
import { refersBack } from '../rag/anaphora';
import { coversPage } from '../rag/page-reference';
import {
  buildDeterministicConversationSummary,
  groundedConversationSummary,
  isConversationSummaryRequest,
} from './conversation-summary';
import {
  acceptedFollowUpChain,
  extractPendingFollowUp,
  hasGenericPendingOffer,
  isAffirmativeFollowUpAnswer,
  pendingAnswerRequest,
} from './follow-up';
import {
  decodeChatHistoryCursor,
  encodeChatHistoryCursor,
} from './chat-history-cursor';
import {
  buildConversationalReply,
  type ConversationalReplyKind,
} from './intent/conversational-replies';
import {
  buildSystemInfoSystemPrompt,
  SYSTEM_INFO_FALLBACK,
} from './context/avend-system-context';
import { isAboutTheSystem } from './intent/system-questions';
import {
  asksForEvidenceProvenance,
  provenanceAfterNoEvidenceMessage,
  salaryInsufficiencyMessage,
} from './intent/evidence-provenance';
import {
  announcesNewTopic,
  announcesNewTopicWithSubject,
  classifyTurnIntent,
  hasEducationalSignal,
  isTopiclessQuestion,
} from './intent/intent-classifier';
import { officialSitesIn } from './intent/official-sites';
import {
  sourceLocationMessage,
  sourceLocationRequestIn,
} from './intent/source-location';
import { normalizeSpanishText } from '../rag/text-normalization';
import {
  detectTopicIntent,
  medicalLeaveTopicIntent,
  type TopicIntent,
} from '../rag/topic-intent';

/** Mensajes que se cargan al retomar una conversación (máximo de get_chat_conversation). */
export const CHAT_CONVERSATION_MESSAGE_LIMIT = 100;

/** Recupera el tema previo cuando se pide un documento por referencia indirecta. */
function refersToPreviouslyMentionedDocument(question: string): boolean {
  const text = question.toLocaleLowerCase('es');
  // Un número de norma identifica un tema propio; no lo sustituimos por el
  // documento citado en un turno anterior.
  if (/\d/u.test(text)) return false;
  return (
    /\b(?:descarg\p{L}*|abrir|ver)\b/iu.test(text) &&
    /\b(?:primero?|segundo?|tercero?|anterior(?:es)?|mencionad[oa]s?|ese|esa|esos|esas|descargarl[oa]s?|descargal[oa]s?)\b/iu.test(
      text,
    )
  );
}

/**
 * Contexto de una propuesta aceptada: conserva la cabecera (donde suele estar
 * el número de la norma) y la cola (donde está la propuesta), sin arrastrar
 * toda la respuesta. El RAG puede así heredar la referencia exacta.
 */
function acceptedFollowUpContext(content: string): string {
  if (content.length <= 2_000) return content;
  return `${content.slice(0, 800)}\n…\n${content.slice(-1_200)}`;
}

/** Nota fija cuando la respuesta se corta por su extensión (tope de tokens o de caracteres). */
export { RAG_TRUNCATION_NOTE };

export interface ChatSource {
  articleReference: string | null;
  documentId: string;
  documentSituation: RetrievedChunk['documentSituation'];
  documentTitle: string;
  documentType: string | null;
  documentVersionId: string;
  id: string;
  issuanceYear: number | null;
  mimeType: string | null;
  moduleName: string | null;
  numeralReference: string | null;
  pageEnd: number;
  pdfPageCount?: number;
  pageStart: number;
  rank: number;
  relevanceScore: number;
  relatedModuleName: string | null;
  relatedSubmoduleName: string | null;
  resolutionNumber: string | null;
  sectionTitle: string | null;
  versionNumber: number;
}

export interface ChatCatalogDocument {
  documentId: string;
  documentType: string;
  issuanceYear: number | null;
  mimeType: string;
  originalFileName: string;
  pageCount: number | null;
  resolutionNumber: string | null;
  title: string;
  versionId: string;
}

function toChatCatalogDocument(
  document: AvailableDocument,
): ChatCatalogDocument {
  return {
    documentId: document.id,
    documentType: document.documentType,
    issuanceYear: document.issuanceYear,
    mimeType: document.mimeType,
    originalFileName: document.originalFileName,
    pageCount: document.pageCount,
    resolutionNumber: document.resolutionNumber,
    title: document.title,
    versionId: document.versionId,
  };
}

export type ChatStreamEvent =
  | {
      data: {
        conversationId: string;
        moduleId: string | null;
        startedNewConversation: boolean;
        userMessageId: string;
      };
      type: 'conversation';
    }
  | { data: { sources: ChatSource[] }; type: 'sources' }
  | { data: { text: string }; type: 'token' }
  /** Respuesta definitiva cuando difiere del texto ya transmitido (citas por bloque). */
  | { data: { text: string }; type: 'answer' }
  | {
      data: { message: string; modules: ResolvedModule[] };
      type: 'clarification';
    }
  | { data: { message: string }; type: 'no_evidence' }
  | {
      data: {
        message: string;
        startsNewTopic?: boolean;
        /** Preguntas recomendadas (catálogo): la interfaz las ofrece como botones. */
        suggestions?: string[];
        /** Archivos elegibles del catálogo, independientes del top-k del RAG. */
        documents?: ChatCatalogDocument[];
      };
      type: 'conversational';
    }
  | {
      data: {
        conversationId: string;
        inReplyToMessageId: string;
        messageId: string;
        /** Temas recomendados al pie de una respuesta con panorama. */
        modules?: ResolvedModule[];
        provider: 'openai' | 'rule';
      };
      type: 'done';
    };

export interface ChatConversationPage {
  items: ChatConversationSummary[];
  nextCursor: string | null;
}

interface CitationBundle {
  inputs: ChatCitationInput[];
  sources: ChatSource[];
}

const MIN_SUBSTANTIVE_CLAIM_CHARS = 30;
type CitationQualitySignal =
  'citation_insufficient' | 'support_insufficient' | 'support_partial';

export interface AnswerCitationQualityEvaluation {
  excerpts: Partial<Record<CitationQualitySignal, string>>;
  signals: CitationQualitySignal[];
}
/** Afirmación: una frase con las citas que la cierran (también agrupadas). */
const CLAIM_PATTERN = new RegExp(
  `[^.!?]+(?:[.!?]+(?:\\s*${CITATION_GROUP.source})*|\\s*$)`,
  'gu',
);

/** Una cita anterior no respalda un epílogo editorial independiente. */
function withoutUncitedEditorialSuffix(
  text: string,
  sourceCount: number,
): string {
  const lastCitation = [...text.matchAll(CITATION_GROUP)].findLast((match) =>
    citesAnySource(match[0], sourceCount),
  );
  if (!lastCitation) return text;

  const citationEnd = lastCitation.index + lastCitation[0].length;
  const suffix = text.slice(citationEnd);
  const label =
    /^([.!?]?)\s+(?:\*\*)?(?:nota(?: editorial)?|observaci[oó]n|aclaraci[oó]n)(?:\*\*)?[ \t]*:/iu.exec(
      suffix,
    );
  if (!label) return text;
  const body = suffix.slice(label[0].length).replace(/^\*\*/u, '').trim();
  if (/\r?\n[ \t]*\r?\n/u.test(body)) return text;
  return text.slice(0, citationEnd) + label[1];
}

function clampScore(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * A deterministic post-generation control complements the evidence-only
 * prompt. It cannot decide legal truth, so it flags a case for human review
 * whenever a substantive claim lacks a source marker or its cited evidence has
 * no meaningful lexical bridge to the claim. Una lista sustentada por una sola
 * fuente se cubre con la cita en su introducción, y dos citas
 * individuales contiguas ([1][2]) son válidas: la corroboración entre el
 * documento oficial y otro que coincide es el formato esperado.
 */
function normalizedReviewExcerpt(claim: string): string {
  return claim.replace(/\s+/gu, ' ').trim().slice(0, 2_000);
}

interface AnswerSegment {
  text: string;
  isListItem: boolean;
}

interface QualityClaim {
  claim: string;
  isListItem: boolean;
  blockCitations: number[];
}

/**
 * Divide un párrafo en segmentos de prosa y de lista. Cada viñeta empieza un
 * segmento propio aunque no lleve punto final, para verificar su cita por
 * separado; las líneas indentadas continúan la viñeta anterior.
 */
function paragraphSegments(paragraph: string): AnswerSegment[] {
  const segments: AnswerSegment[] = [];
  let current: string[] = [];
  let currentIsListItem = false;
  const flush = () => {
    if (!current.length) return;
    segments.push({ text: current.join('\n'), isListItem: currentIsListItem });
    current = [];
    currentIsListItem = false;
  };

  for (const line of paragraph.split('\n')) {
    if (LIST_ITEM_LINE.test(line)) {
      flush();
      currentIsListItem = true;
      current.push(line);
      continue;
    }
    if (currentIsListItem && /^[ \t\u00A0]+/u.test(line)) {
      current.push(line);
      continue;
    }
    if (currentIsListItem) flush();
    current.push(line);
  }
  flush();
  return segments;
}

/**
 * Afirmaciones de un párrafo con la cita de bloque que las cubre, si la hay.
 * La introducción es el bloque de prosa inmediatamente anterior a cada lista;
 * se recogen sus citas aunque la frase esté partida en varias líneas.
 */
function paragraphClaims(paragraph: string): QualityClaim[] {
  const segments = paragraphSegments(paragraph);
  return segments.flatMap((segment, index) => {
    let blockCitations: number[] = [];
    if (segment.isListItem) {
      let runStart = index;
      while (runStart > 0 && segments[runStart - 1].isListItem) {
        runStart -= 1;
      }
      const intro = runStart > 0 ? segments[runStart - 1] : null;
      blockCitations = intro ? [...new Set(citedIndexes(intro.text))] : [];
    }
    return [...segment.text.matchAll(CLAIM_PATTERN)].map((match) => ({
      claim: match[0].replace(/∶/gu, '.').trim(),
      isListItem: segment.isListItem,
      blockCitations,
    }));
  });
}

export function evaluateAnswerCitationQualityDetails(
  answer: string,
  sources: RetrievedChunk[],
  options: { reviewUnverified?: boolean } = {},
): AnswerCitationQualityEvaluation {
  if (!sources.length) {
    return { excerpts: {}, signals: ['support_insufficient'] };
  }

  const signals = new Set<CitationQualitySignal>();
  const excerpts: AnswerCitationQualityEvaluation['excerpts'] = {};
  const normalizedAnswer = answer
    .replace(/\r/gu, '')
    // N.° y numerales decimales no terminan una oración.
    .replace(/N\.\s*°/giu, 'N°')
    .replace(/(?<=\d)\.(?=\d)/gu, '∶')
    // Los modelos separan los elementos de una lista con líneas en blanco; se
    // tratan como un solo bloque para reconocer la introducción de cada lista.
    .replace(/\n{2,}(?=[ \t\u00A0]*(?:[-*•–—]|\d+[.)])[ \t\u00A0])/gu, '\n');
  const claims = normalizedAnswer
    .split(/\n{2,}/gu)
    .flatMap(paragraphClaims)
    .filter(({ claim, isListItem }) => {
      const withoutCitation = withoutCitations(claim);
      const text = withoutCitation.replace(LIST_ITEM_LINE, '');
      // La longitud se mide antes de retirar el marcador, como antes: una
      // viñeta de 30 caracteres no deja de revisarse por el guion.
      return (
        withoutCitation.replace(/\s+/gu, '').length >=
          MIN_SUBSTANTIVE_CLAIM_CHARS ||
        // Una viñeta breve con una fecha o una cifra también es verificable;
        // «Sí» o «No» no añaden ruido a la revisión.
        (isListItem &&
          (/\d{2,}/u.test(text) ||
            (/\d/u.test(text) && /\p{L}{2}/u.test(text))))
      );
    });

  for (const [
    index,
    { claim, isListItem, blockCitations },
  ] of claims.entries()) {
    // Solo la pregunta de cierre (la última del mensaje) no exige cita: es una
    // invitación al siguiente paso, no una afirmación.
    if (
      index === claims.length - 1 &&
      (claim.startsWith('¿') || /\?\s*$/u.test(claim))
    ) {
      continue;
    }

    const citationIndexes = citedIndexes(claim);
    if (!citationIndexes.length) {
      // Cita de bloque: la cita de la introducción de la lista cubre sus
      // ítems, nunca la prosa del párrafo (una afirmación suelta debe llevar
      // su propia cita).
      const blockSources = (isListItem ? blockCitations : [])
        .map((rank) => sources[rank - 1])
        .filter((source): source is RetrievedChunk => Boolean(source));
      if (blockSources.length) {
        // Cada ítem debe quedar respaldado por una sola fuente del bloque: no
        // se combinan el puente léxico de una con las cifras de otra.
        if (
          !blockSources.some(
            (source) =>
              sourceSupportsClaim(claim, source) &&
              claimNumbersAppearInSources(claim, [source]),
          )
        ) {
          signals.add('citation_insufficient');
          excerpts.citation_insufficient ??= normalizedReviewExcerpt(claim);
        }
        continue;
      }
      signals.add('support_partial');
      excerpts.support_partial ??= normalizedReviewExcerpt(claim);
      continue;
    }

    const citedSources = citationIndexes
      .map((index) => sources[index - 1])
      .filter((source): source is RetrievedChunk => Boolean(source));
    if (
      citedSources.length !== citationIndexes.length ||
      !citedSources.some(
        (source) =>
          sourceSupportsClaim(claim, source) &&
          claimNumbersAppearInSources(claim, [source]),
      )
    ) {
      signals.add('citation_insufficient');
      excerpts.citation_insufficient ??= normalizedReviewExcerpt(claim);
    }
  }

  if (options.reviewUnverified && hasUnverifiedCitedClaim(answer, sources)) {
    signals.add('support_partial');
    excerpts.support_partial ??= normalizedReviewExcerpt(answer);
  }
  return { excerpts, signals: [...signals] };
}

export function hasUnverifiedCitedClaim(
  answer: string,
  sources: RetrievedChunk[],
): boolean {
  return answer
    .split(/\n{2,}/gu)
    .flatMap(paragraphClaims)
    .some(({ claim, blockCitations }) => {
      const ranks = citedIndexes(claim);
      const evidence = (ranks.length ? ranks : blockCitations)
        .map((rank) => sources[rank - 1])
        .filter((source): source is RetrievedChunk => Boolean(source));
      return (
        evidence.length > 0 &&
        !evidence.some(
          (source) => assessClaimSupport(claim, source) === 'supported',
        )
      );
    });
}

/** Only explicit textual contradictions are a rejection, not an unknown paraphrase. */
export function hasContradictedCitedClaim(
  answer: string,
  sources: readonly RetrievedChunk[],
  includeOmittedQualifications = false,
): boolean {
  const claims = answer
    .split(/\n{2,}/gu)
    .flatMap(paragraphClaims)
    .map(({ claim, blockCitations }) => {
      const ranks = citedIndexes(claim);
      const evidence = (ranks.length ? ranks : blockCitations)
        .map((rank) => sources[rank - 1])
        .filter((source): source is RetrievedChunk => Boolean(source));
      return { claim, evidence };
    });
  return claims.some(({ claim, evidence }, index) => {
    const following = claims[index + 1];
    if (
      includeOmittedQualifications &&
      (evidence.some((source) =>
        omitsCitedQualification(
          claim,
          source,
          following?.evidence.includes(source) ? following.claim : undefined,
        ),
      ) ||
        omitsCitedContinuation(claim, evidence, sources, following))
    )
      return true;
    const assessments = evidence.map((source) =>
      assessClaimSupport(claim, source),
    );
    return (
      !assessments.includes('supported') && assessments.includes('contradicted')
    );
  });
}

/**
 * Compatibility wrapper used by callers that only need the quality flags.
 * The detailed evaluation is persisted by the chat flow so the administrator
 * can see the concrete answer fragment that needs review.
 */
export function evaluateAnswerCitationQuality(
  answer: string,
  sources: RetrievedChunk[],
): CitationQualitySignal[] {
  return evaluateAnswerCitationQualityDetails(answer, sources).signals;
}

function sourceIncludesModuleContext(
  source: RetrievedChunk,
  moduleId: string,
): boolean {
  return Boolean(
    source.moduleAssociations?.some(
      (association) =>
        association.rootModuleId === moduleId ||
        association.submoduleId === moduleId,
    ) ?? source.moduleIds.includes(moduleId),
  );
}

function selectCitationModule(
  source: RetrievedChunk,
  selectedModuleId: string | null,
  detectedSubmoduleId: string | null,
): string | null {
  if (
    detectedSubmoduleId &&
    sourceIncludesModuleContext(source, detectedSubmoduleId)
  ) {
    return detectedSubmoduleId;
  }
  if (
    selectedModuleId &&
    sourceIncludesModuleContext(source, selectedModuleId)
  ) {
    return selectedModuleId;
  }
  if (selectedModuleId) return source.moduleIds[0] ?? null;
  return source.moduleIds.length === 1 ? (source.moduleIds[0] ?? null) : null;
}

/**
 * Nombre del módulo con el que se guarda la cita. Antes la fuente en vivo decía
 * «No especificado» cuando el documento tenía varios módulos, y el historial
 * mostraba el módulo guardado: la misma fuente cambiaba de «Proceso».
 */
function citationModuleName(
  source: RetrievedChunk,
  moduleId: string | null,
): string | null {
  if (!moduleId) return null;
  for (const association of source.moduleAssociations ?? []) {
    if (association.submoduleId === moduleId) return association.submoduleName;
    if (association.rootModuleId === moduleId) {
      return association.rootModuleName;
    }
  }
  const index = source.moduleIds.indexOf(moduleId);
  return index >= 0 ? (source.moduleNames[index] ?? null) : null;
}

function toCitationBundle(
  retrieved: RetrievedChunk[],
  selectedModuleId: string | null,
  relatedModule: ResolvedModule | null,
  relatedSubmodule: ResolvedModule | null,
  crossModule = false,
): CitationBundle {
  const inputs: ChatCitationInput[] = [];
  const sources: ChatSource[] = [];

  retrieved.forEach((source, index) => {
    const sourceId = randomUUID();
    const relevanceScore = clampScore(source.semanticScore);
    const citationModuleId = selectCitationModule(
      source,
      selectedModuleId,
      relatedSubmodule?.id ?? null,
    );
    inputs.push({
      chunkId: source.chunkId,
      crossModule,
      moduleId: citationModuleId,
      relevanceScore,
      sourceId,
    });
    sources.push({
      articleReference: source.articleReference,
      documentId: source.documentId,
      documentSituation: source.documentSituation,
      documentTitle: source.documentTitle,
      documentType: source.documentType ?? null,
      documentVersionId: source.documentVersionId,
      id: sourceId,
      issuanceYear: source.issuanceYear ?? null,
      mimeType: source.mimeType ?? null,
      moduleName: citationModuleName(source, citationModuleId),
      numeralReference: source.numeralReference,
      pageEnd: source.pageEnd,
      ...(source.pdfPageCount ? { pdfPageCount: source.pdfPageCount } : {}),
      pageStart: source.pageStart,
      rank: index + 1,
      relevanceScore,
      relatedModuleName: relatedModule?.name ?? null,
      relatedSubmoduleName: relatedSubmodule?.name ?? null,
      resolutionNumber: source.resolutionNumber ?? null,
      sectionTitle: source.sectionTitle,
      versionNumber: source.versionNumber,
    });
  });

  return { inputs, sources };
}

function moduleMention(modules: ResolvedModule[]): string | null {
  const names = [...new Set(modules.map((module) => module.name.trim()))]
    .filter(Boolean)
    .slice(0, 4);
  if (!names.length) return null;
  if (names.length === 1) return `el tema ${names[0]}`;
  if (names.length === 2) return `los temas ${names[0]} y ${names[1]}`;
  return `los temas ${names.slice(0, -1).join(', ')} y ${names.at(-1)}`;
}

/**
 * Temas recomendados al pie de una respuesta. En una ruta ambigua se ofrecen
 * los módulos en conflicto; en una respuesta ya resuelta, los módulos de las
 * fuentes recuperadas. Así el panorama salarial conserva los botones que antes
 * solo acompañaban a la aclaración.
 */
function recommendedModules(
  modules: readonly ResolvedModule[] | null,
  sources: readonly RetrievedChunk[],
): ResolvedModule[] {
  if (modules?.length) return [...modules].slice(0, 4);
  const found = new Map<string, ResolvedModule>();
  for (const source of sources) {
    source.moduleIds.forEach((id, index) => {
      const name = source.moduleNames[index];
      if (!id || !name || found.has(id)) return;
      found.set(id, { id, name });
    });
  }
  return [...found.values()].slice(0, 4);
}

/**
 * Una consulta de remuneración amplia no admite un monto único: antes de
 * comparar resultados del RAG, hay que conocer la condición que cambia la
 * respuesta. Esta detección solo ajusta el lenguaje de la aclaración; no
 * aporta importes, normas ni hechos que las fuentes no hayan confirmado.
 */
function isEducatorRemunerationQuestion(question: string): boolean {
  const normalized = normalizeSpanishText(question);
  const remunerationTerm =
    /\b(?:remuneracion(?:es)?|sueldo(?:s)?|salario(?:s)?|ingreso(?:s)?|pago(?:s)?|gana(?:n)?|cobra(?:n)?|percibe(?:n|r)?)\b/u;
  const educatorTerm =
    /\b(?:docente(?:s)?|profesor(?:a|as|es)?|maestr(?:o|a|os|as)|auxiliar(?:es)?|direct(?:or|ora|ores|oras))\b/u;

  return remunerationTerm.test(normalized) && educatorTerm.test(normalized);
}

/**
 * La ambigüedad es una señal de que el RAG halló rutas posibles, no una base
 * para atribuir un extracto o un monto al caso de la persona. Se mencionan los
 * temas recuperados y se solicita la condición decisiva; las citas solo se
 * exhiben cuando una respuesta concreta puede sustentarse de forma segura.
 */
function ambiguityMessage(question: string, modules: ResolvedModule[]): string {
  const foundTopics = moduleMention(modules);
  if (isEducatorRemunerationQuestion(question)) {
    const context = foundTopics
      ? `La búsqueda encontró información relacionada con ${foundTopics}.`
      : '';
    return [
      'Puedo darte el panorama de la remuneración docente con las condiciones que cambian la cifra.',
      context,
      'Para afinar tu caso, ¿tu consulta es del sector público o privado?',
    ]
      .join(' ')
      .replace(/\s{2,}/gu, ' ')
      .trim();
  }

  const context = foundTopics
    ? `La búsqueda encontró información relacionada con ${foundTopics}.`
    : '';
  return [
    'Para orientarte con precisión necesito identificar el trámite antes de elegir una respuesta.',
    context,
    '¿Qué trámite o proceso concreto deseas consultar?',
  ]
    .join(' ')
    .replace(/\s{2,}/gu, ' ')
    .trim();
}

/**
 * Sustitución segura cuando una tabla salarial no permite asociar el importe
 * con la condición correcta. Se prefiere pedir el dato decisivo antes que
 * mostrar una cifra que podría pertenecer a otra fila.
 */
function salaryEvidenceClarificationMessage(): string {
  return 'Tengo información salarial, pero necesito un dato para no darte una cifra equivocada: ¿me confirmas tu jornada, vínculo, cargo o escala?';
}

/**
 * Factores salariales que hereda un turno. Una propuesta aceptada solo hereda
 * si la consulta efectiva sigue siendo salarial o declara un factor de la
 * cifra; el texto de la propuesta nunca cuenta como declaración de la persona.
 */
export function salaryQuestionsForTurn(input: {
  acceptedQuestion: string | null;
  effectiveQuestion: string;
  forceSalaryContext: boolean;
  priorUserQuestions: readonly string[];
}): string[] {
  const profile = salaryQuestionProfile(input.effectiveQuestion);
  const normalized = normalizeSpanishText(input.effectiveQuestion);
  const factorFollowUp =
    /^(?:¿\s*)?(?:y|e|pero|entonces|ademas|tambien|o)\b/u.test(normalized) ||
    refersBack(input.effectiveQuestion) ||
    /\b(?:para|en|del?) (?:el |la )?(?:cargo|nivel|escala|condicion|regimen|ano)\b/u.test(
      normalized,
    );
  if (input.acceptedQuestion) {
    // Una pregunta con tema propio que solo menciona horas (por ejemplo, una
    // licencia de 40 horas) no es una consulta salarial y no hereda factores.
    const topicText = normalized.replace(
      /\b(?:horas?|jornadas?|carga horaria|escala magisterial|escala remunerativa)\b/gu,
      ' ',
    );
    if (
      !profile.isSalaryQuestion &&
      !(factorFollowUp && !hasTopicTerm(topicText))
    ) {
      return [];
    }
    // Un cambio explícito de cargo no hereda el año, la jornada ni la escala de
    // la consulta anterior: son factores de otro perfil.
    const priorSalaryQuestion = [...input.priorUserQuestions]
      .reverse()
      .find((prior) => salaryQuestionProfile(prior).isSalaryQuestion);
    const priorRole = priorSalaryQuestion
      ? salaryQuestionProfile(priorSalaryQuestion).role
      : null;
    if (
      profile.role !== null &&
      priorRole !== null &&
      profile.role !== priorRole
    ) {
      return [];
    }
    // Una propuesta aceptada solo hereda factores cuando la pregunta efectiva
    // declara uno de ellos (horas, escala, cargo, condición o año). Una
    // consulta salarial nueva («¿cuánto gana un director?») no arrastra el año
    // o la jornada de la consulta anterior.
    const declaresFactor =
      profile.jornadaHours !== null ||
      profile.scale !== null ||
      profile.asksSpecialAllocation ||
      (factorFollowUp &&
        (profile.condition !== null ||
          profile.role !== null ||
          profile.year !== null));
    if (!declaresFactor) return [];
    return inheritedFactorQuestions(
      input.effectiveQuestion,
      input.priorUserQuestions,
      true,
    );
  }
  return inheritedFactorQuestions(
    input.effectiveQuestion,
    input.priorUserQuestions,
    input.forceSalaryContext,
  );
}

/**
 * Aviso de alcance histórico que acompaña a una insuficiencia. Se detecta de
 * forma heurística, así que se ofrece revisar antecedentes solo en el alcance
 * vigente. Compartido por todas las insuficiencias para que no diverjan.
 */
function historicalScopeHint(retrievalScope: RetrievalScope): string {
  return retrievalScope === 'current'
    ? ' Si tu consulta se refiere a una norma anterior o a un antecedente histórico, indícamelo y con gusto lo reviso.'
    : '';
}

/**
 * Mensaje de "sin evidencia" (Hito 3, Fase 9). Amable y sin suposiciones. Cuando
 * la consulta se resolvió con alcance vigente (`current`), invita a revisar
 * antecedentes/versiones anteriores por si la intención era histórica, ya que el
 * alcance se detecta de forma heurística. NUNCA completa la respuesta.
 */
export function noEvidenceMessage(retrievalScope: RetrievalScope): string {
  return `${RAG_NO_EVIDENCE_MESSAGE}${historicalScopeHint(retrievalScope)}`;
}

/**
 * Tema de la consulta para nombrarlo en una insuficiencia específica. No
 * interpreta ni completa la pregunta: solo la cita limpia y acotada, para que
 * la persona reconozca de qué se está hablando.
 */
function consultationTopic(question: string): string | null {
  const clean = question
    .replace(/\s+/gu, ' ')
    .replace(/^¿\s*/u, '')
    .replace(/[?!.]+$/u, '')
    .trim();
  if (!clean) return null;
  if (clean.length <= 120) return clean;
  const cut = clean.slice(0, 120);
  const boundary = cut.lastIndexOf(' ');
  return `${(boundary > 60 ? cut.slice(0, boundary) : cut).trim()}…`;
}

/**
 * Insuficiencia específica de un módulo sin documentación cargada. No pide una
 * aclaración ni propone otros temas: la pregunta puede ser comprensible y aun
 * así no existir fuente. No afirma nada normativo ni reutiliza documentos de
 * otro módulo.
 */
export function moduleWithoutDocumentsMessage(
  moduleName: string | null,
  question: string,
): string {
  const topic = consultationTopic(question);
  const module = moduleName?.trim() || null;
  if (module && topic) {
    return `Por ahora no cuento con documentación disponible sobre «${topic}» en el módulo «${module}», por lo que no puedo darte una explicación normativa verificada.`;
  }
  if (module) {
    return `Por ahora no cuento con documentación disponible en el módulo «${module}», por lo que no puedo darte una explicación normativa verificada sobre esta consulta.`;
  }
  return RAG_NO_EVIDENCE_MESSAGE;
}

/**
 * Hueco del módulo legal: la ley y su reglamento no están cargados como
 * documentos. Se nombra la carencia concreta para no sustituirla por normas
 * relacionadas ni por conocimiento externo.
 */
export function legalEvidenceGapMessage(question: string): string {
  const subject = '';
  const asked = normalizeSpanishText(question);
  if (/\bderechos?\b/u.test(asked) && /\bdeberes?\b/u.test(asked)) {
    return `No encontré en el corpus el texto de la Ley N.º 29944 (Ley de Reforma Magisterial) ni el de su Reglamento, aprobado por D. S. N.º 004-2013-ED${subject}. Sin ese texto no puedo enumerar los derechos ni los deberes de los docentes ni citar sus artículos. Las normas relacionadas que citan la ley no sustituyen su texto.`;
  }
  const base = `No encontré en el corpus el texto de la Ley N.º 29944 (Ley de Reforma Magisterial) ni el de su Reglamento, aprobado por D. S. N.º 004-2013-ED${subject}.`;
  const matter = legalTopic(question);
  if (matter === 'generic') {
    return `No encontré en el corpus la norma específica que responde a esta consulta dentro del módulo «Ley y reglamento»${subject}. Las normas que solo citan la ley no sustituyen su texto; indícame el número o el artículo concreto si lo conoces.`;
  }
  if (matter === 'rights') {
    return `${base} Sin ese texto no puedo enumerar los derechos de los docentes ni citar sus artículos. Las normas relacionadas que citan la ley no sustituyen su texto.`;
  }
  if (matter === 'duties') {
    return `${base} Sin ese texto no puedo enumerar los deberes de los docentes ni citar sus artículos. Las normas relacionadas que citan la ley no sustituyen su texto.`;
  }
  if (matter === 'modification') {
    return `${base} Sin el texto de la norma modificatoria no puedo determinar qué artículo cambió ni si el texto original sigue vigente. Las normas relacionadas que citan la ley no sustituyen su texto.`;
  }
  if (matter === 'regulation') {
    return `${base} Son dos normas distintas: la ley y su reglamento; como no están cargadas, no puedo comparar su contenido ni citar sus artículos.`;
  }
  return `${base} Por eso no puedo darte una explicación verificada de sus artículos. Las normas relacionadas que citan la ley no sustituyen su texto.`;
}

/**
 * Hueco de evidencia dentro de un módulo que sí tiene documentos. Se distingue
 * de `moduleWithoutDocumentsMessage`: aquí el módulo está cargado y lo que
 * falta es un documento que trate esta consulta. Conserva la invitación a
 * revisar antecedentes cuando el alcance es vigente, igual que la insuficiencia
 * general, y no reutiliza fuentes de otros módulos.
 */
export function moduleEvidenceGapMessage(
  moduleName: string | null,
  question: string,
  retrievalScope: RetrievalScope,
): string {
  const topic = consultationTopic(question);
  const module = moduleName?.trim() || null;
  if (!module) return noEvidenceMessage(retrievalScope);
  const base = topic
    ? `No encontré evidencia documental disponible en el módulo «${module}» sobre «${topic}», así que no puedo darte una explicación normativa verificada.`
    : `No encontré evidencia documental disponible en el módulo «${module}» para responder esta consulta, así que no puedo darte una explicación normativa verificada.`;
  return `${base}${historicalScopeHint(retrievalScope)}`;
}

/**
 * Insuficiencia del chat general cuando la intención temática sí se identificó
 * pero no hay fuente que la trate. Nombra el tema (y el módulo que lo cubre si
 * está vacío) y no propone módulos alternativos: la persona no tiene que elegir
 * un tema ni cambiar de conversación.
 */
export function topicIntentWithoutEvidenceMessage(
  intent: TopicIntent,
  documented: boolean | null,
): string {
  if (documented === false) {
    return `Por ahora no cuento con documentación disponible sobre ${intent.label} en el módulo «${intent.moduleName}», por lo que no puedo darte una explicación normativa verificada.`;
  }
  return `Identifiqué que tu consulta trata sobre ${intent.label}, pero no encontré evidencia documental disponible para responderla, así que no puedo darte una explicación normativa verificada.`;
}

/**
 * Negativa verificable cuando la persona pide una norma concreta que no forma
 * parte de la evidencia aprobada. Solo repite identidades extraídas de la
 * pregunta: no completa títulos, vigencia ni contenido con conocimiento del
 * modelo.
 */
export function missingExactReferencesMessage(
  references: readonly { display: string }[],
): string {
  const labels = references.map(({ display }) => display);
  const named =
    labels.length <= 1
      ? labels[0]
      : `${labels.slice(0, -1).join(', ')} y ${labels.at(-1)}`;
  return `No encontré evidencia disponible y aprobada de ${named}. Para no atribuirle contenido de otra norma, no usaré documentos parecidos como sustituto. Verifica el número indicado o vuelve a consultar cuando el documento esté disponible.`;
}

/** Solicita completar una identidad normativa antes de buscar por similitud. */
export function incompleteExactReferencesMessage(
  references: readonly { display: string }[],
): string {
  const labels = references.map(({ display }) => display);
  const named =
    labels.length <= 1
      ? labels[0]
      : `${labels.slice(0, -1).join(', ')} y ${labels.at(-1)}`;
  const subject = labels.length > 1 ? 'Las referencias' : 'La referencia';
  const state = labels.length > 1 ? 'no están completas' : 'no está completa';
  return `${subject} ${named} ${state} para identificar una norma sin ambigüedad. Indica el número, el año y la entidad emisora tal como aparecen en el documento; hasta entonces no usaré una norma parecida como sustituto.`;
}

/** Marca del modo asesor, tolerante a variantes («[[FUERA_DE_ÁMBITO]]»). */
const ADVISORY_OUT_OF_SCOPE_MARKER_PATTERN =
  /\[\[\s*FUERA[\s_-]*DE[\s_-]*[AÁ]MBITO\s*\]\]/iu;
/** Tope de la respuesta amable a un pedido ajeno: dos o tres frases. */
const MAX_ADVISORY_OUT_OF_SCOPE_CHARS = 600;

/** Los módulos activos cambian poco: se releen cada 2 minutos. */
const MODULES_CACHE_MS = 2 * 60 * 1000;

@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);
  /** Pregunta salarial del turno en curso: solo afecta al texto de insuficiencia. */
  private modulesCache: {
    expiresAt: number;
    promise: Promise<ActiveChatModule[]>;
  } | null = null;

  constructor(
    @Inject(RAG_ANSWER_GATEWAY) private readonly answerGateway: AnswerGateway,
    @Inject(SUPABASE_CHAT_GATEWAY)
    private readonly historyGateway: ChatHistoryGateway,
    private readonly ragService: RagService,
    private readonly configService: ConfigService,
    private readonly faqMemoryService: FaqMemoryService,
    @Optional() private readonly catalogService?: ChatCatalogService,
    @Optional()
    @Inject(SUPABASE_TEACHER_UPDATES_GATEWAY)
    private readonly teacherUpdates?: TeacherUpdatesGateway,
    @Optional() private readonly turnInterpreter?: TurnInterpreter,
  ) {}

  /**
   * Consultas del docente que quedaron sin sustento y ya se resolvieron (se
   * cargó la documentación), de los últimos 30 días: puede volver a preguntar.
   */
  listUpdates(
    authorization: AuthorizationContext,
  ): Promise<ResolvedConsultation[]> {
    if (!this.teacherUpdates) return Promise.resolve([]);
    const since = new Date(
      Date.now() - TEACHER_UPDATES_WINDOW_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString();
    return this.teacherUpdates.listResolvedConsultations({
      since,
      userId: authorization.userId,
    });
  }

  getConversation(
    conversationId: string,
    authorization: AuthorizationContext,
  ): Promise<unknown> {
    // Al retomar una conversación se muestran hasta 100 mensajes (tope de la
    // RPC y del esquema web). Con el límite del listado (20) las primeras
    // respuestas de una consulta larga y sus fuentes quedaban inaccesibles.
    return this.historyGateway.getConversation({
      conversationId,
      limit: CHAT_CONVERSATION_MESSAGE_LIMIT,
      userId: authorization.userId,
    });
  }

  createSourceDownloadUrl(
    sourceId: string,
    authorization: AuthorizationContext,
    disposition: 'attachment' | 'inline' = 'inline',
  ): Promise<ChatSourceDownload> {
    return this.historyGateway.createSourceDownloadUrl({
      disposition,
      sourceId,
      ttlSeconds: 60,
      userId: authorization.userId,
    });
  }

  createCatalogDocumentDownloadUrl(
    documentVersionId: string,
    authorization: AuthorizationContext,
  ): Promise<ChatCatalogDocumentDownload> {
    return this.historyGateway.createCatalogDocumentDownloadUrl({
      documentVersionId,
      ttlSeconds: 60,
      userId: authorization.userId,
    });
  }

  async listConversations(
    limit: number | undefined,
    cursor: string | undefined,
    authorization: AuthorizationContext,
  ): Promise<ChatConversationPage> {
    const pageLimit = limit ?? this.historyLimit();
    const page = await this.historyGateway.listConversations({
      cursor: decodeChatHistoryCursor(cursor),
      limit: pageLimit + 1,
      userId: authorization.userId,
    });

    const items = page.slice(0, pageLimit);
    const lastItem = items.at(-1);
    return {
      items,
      nextCursor:
        page.length > pageLimit && lastItem
          ? encodeChatHistoryCursor({
              id: lastItem.id,
              updatedAt: lastItem.updatedAt,
            })
          : null,
    };
  }

  deleteConversation(
    conversationId: string,
    authorization: AuthorizationContext,
  ): Promise<DeletedChatConversation> {
    return this.historyGateway.deleteConversation({
      conversationId,
      userId: authorization.userId,
    });
  }

  recordTechnicalFailure(
    input: {
      conversationId: string;
      errorCode: string;
      userMessageId: string;
    },
    authorization: AuthorizationContext,
  ): Promise<void> {
    return this.historyGateway.recordTechnicalFailure({
      ...input,
      userId: authorization.userId,
    });
  }

  listModules(): Promise<ActiveChatModule[]> {
    return this.historyGateway.listActiveModules();
  }

  async *stream(input: {
    abortSignal?: AbortSignal;
    authorization: AuthorizationContext;
    conversationId: string | null;
    question: string;
    selectedModuleId: string | null;
  }): AsyncIterable<ChatStreamEvent> {
    if (input.abortSignal?.aborted) return;
    const iterator = this.streamTurn(input)[Symbol.asyncIterator]();
    try {
      while (!input.abortSignal?.aborted) {
        const item = await iterator.next();
        if (item.done || input.abortSignal?.aborted) return;
        yield item.value;
      }
    } catch (error) {
      if (!input.abortSignal?.aborted) throw error;
    } finally {
      await iterator.return?.();
    }
  }

  private async *streamTurn(input: {
    abortSignal?: AbortSignal;
    authorization: AuthorizationContext;
    conversationId: string | null;
    question: string;
    selectedModuleId: string | null;
  }): AsyncIterable<ChatStreamEvent> {
    const completeTurn = async (
      completion: Parameters<ChatHistoryGateway['completeTurn']>[0],
    ) => {
      input.abortSignal?.throwIfAborted();
      const completed = await this.historyGateway.completeTurn(completion);
      input.abortSignal?.throwIfAborted();
      return completed;
    };
    // Carriles no-RAG (Hito 3, Fases 2 y 10): los turnos sociales
    // (saludo/agradecimiento/acuse/despedida/anuncio/capacidad) se responden con
    // calidez y los ajenos al ámbito se declinan con cortesía reorientando —
    // ambos SIN activar el RAG, sin persistir turno y sin ensuciar las colas
    // (efímeros). Fail-closed: cualquier señal de dominio, mezcla o duda la
    // enruta `classifyTurnIntent` a `domain`, que sigue el flujo evidence-only
    // de abajo. No crear conversación por "hola"/"gracias" cumple el lineamiento
    // de historial.
    // Las correcciones automáticas de una letra se usan solo para entender y
    // buscar; en el historial queda exactamente lo que la persona escribió.
    // Si la corrección necesita inferir más de una letra o empata entre
    // conceptos, se pide confirmación antes de consultar el corpus.
    const recovery = recoverDomainQuery(input.question);
    const question = recovery.normalizedQuestion;

    const intent = classifyTurnIntent(question, {
      inConversation: Boolean(input.conversationId),
    });

    if (
      recovery.clarification &&
      intent.lane === 'domain' &&
      (!input.conversationId ||
        hasStrongDomainSignal(normalizeSpanishText(question)))
    ) {
      // En un módulo sin documentación no hay nada que la corrección pueda
      // desbloquear: pedir que reescriba la palabra sería una aclaración
      // inútil. Se deja seguir el flujo, que informa la ausencia documental.
      const selectedCorpus = await this.moduleCorpusState(
        input.selectedModuleId,
      );
      if (!selectedCorpus || selectedCorpus.documented) {
        yield* this.askForOrthographicClarification({
          abortSignal: input.abortSignal,
          clarification: recovery.clarification,
          conversationId: input.conversationId,
          question: input.question,
          userId: input.authorization.userId,
        });
        return;
      }
    }

    // Metapetición sobre la propia conversación: se responde con la memoria de
    // la sesión y no con el corpus. Sin turno nuevo: es una vista efímera, igual
    // que el catálogo, y no debe entrar a la cola de consultas sin sustento.
    if (isConversationSummaryRequest(question)) {
      yield* this.conversationSummary({
        abortSignal: input.abortSignal,
        conversationId: input.conversationId,
        question,
        userId: input.authorization.userId,
      });
      return;
    }

    // «Sí», «claro», «dale»… Antes de responder como charla, se comprueba si la
    // última respuesta propia dejó una propuesta pendiente. Si existe, la
    // consulta efectiva es esa propuesta; en el historial queda el «sí» real.
    let acceptedQuestion: string | null = null;
    let prefetchedContext: ChatConversationContext | null = null;
    if (input.conversationId && isAffirmativeFollowUpAnswer(question)) {
      try {
        prefetchedContext = this.historyGateway.getConversationSnapshot
          ? await this.historyGateway.getConversationSnapshot({
              conversationId: input.conversationId,
              limit: MAX_CHAT_CONTEXT_MESSAGES,
              userId: input.authorization.userId,
            })
          : await this.historyGateway.getConversationContext({
              characterLimit: MAX_CHAT_CONTEXT_CHARS,
              conversationId: input.conversationId,
              messageLimit: MAX_CHAT_CONTEXT_MESSAGES,
              userId: input.authorization.userId,
            });
        acceptedQuestion =
          extractPendingFollowUp(prefetchedContext.messages)?.question ?? null;
      } catch (error) {
        this.logger.warn(
          `No se pudo comprobar la propuesta pendiente: ${
            error instanceof Error ? error.message : 'error desconocido'
          }`,
        );
      }
    }
    const samePendingModule = Boolean(
      prefetchedContext &&
      (input.selectedModuleId === null ||
        input.selectedModuleId === prefetchedContext.selectedModuleId),
    );
    if (!samePendingModule) {
      // El usuario cambió de módulo mientras la conversación estaba abierta: su
      // elección manda y no se reutiliza una propuesta del módulo anterior.
      acceptedQuestion = null;
    }
    let effectiveQuestion = acceptedQuestion ?? question;

    if (!acceptedQuestion && isAboutTheSystem(question)) {
      yield* this.answerAboutSystem({
        abortSignal: input.abortSignal,
        conversationContext: prefetchedContext?.messages ?? [],
        question,
      });
      return;
    }

    if (acceptedQuestion && isConversationSummaryRequest(acceptedQuestion)) {
      yield* this.conversationSummary({
        abortSignal: input.abortSignal,
        conversationId: input.conversationId,
        question: acceptedQuestion,
        userId: input.authorization.userId,
      });
      return;
    }

    if (
      samePendingModule &&
      !acceptedQuestion &&
      prefetchedContext &&
      hasGenericPendingOffer(prefetchedContext.messages)
    ) {
      // «¿Necesitas algo más?» / «¿Quieres saber más?»: un «sí» no tiene tema
      // para el RAG; se responde con calidez y se pide la consulta concreta.
      yield {
        data: { message: buildConversationalReply('acknowledgment') },
        type: 'conversational',
      };
      return;
    }

    const pendingData =
      samePendingModule && !acceptedQuestion && prefetchedContext
        ? pendingAnswerRequest(prefetchedContext.messages)
        : null;
    if (pendingData) {
      yield {
        data: {
          message: `Para continuar, indícame el dato que falta. ${pendingData}`,
        },
        type: 'conversational',
      };
      return;
    }

    if (
      samePendingModule &&
      !acceptedQuestion &&
      prefetchedContext?.messages.at(-1)?.role === 'clarification'
    ) {
      const pendingClarification =
        prefetchedContext.messages.at(-1)?.content ?? '';
      if (
        pendingClarification.includes('Para no adivinar entre esas opciones,')
      ) {
        // Una duda ortográfica con alternativas empatadas no tiene botones ni
        // una propuesta aceptable con «sí»: se pide reescribir la palabra.
        yield {
          data: {
            message:
              'Para continuar, escribe de otra forma la palabra que te señalé. Así evito elegir una opción equivocada por ti.',
          },
          type: 'conversational',
        };
        return;
      }
      // El turno anterior pidió un dato o eligió entre varios temas. Un «sí» a
      // secas no responde esa pregunta: se invita a usar las opciones que ya
      // están en pantalla en vez de buscar «sí» en el corpus y caer en
      // «sin evidencia».
      yield {
        data: {
          message:
            'Para continuar, elige uno de los temas que te mostré en los botones o escríbeme el trámite o proceso concreto que quieres consultar.',
        },
        type: 'conversational',
      };
      return;
    }

    if (
      !acceptedQuestion &&
      intent.lane === 'social' &&
      intent.subtype === 'catalog' &&
      input.selectedModuleId
    ) {
      const scoped = await this.overviewReply(question, {
        forceSelected: true,
        inConversation: false,
        selectedModuleId: input.selectedModuleId,
      });
      if (scoped) {
        yield scoped;
        return;
      }
    }
    if (
      !acceptedQuestion &&
      (intent.lane === 'social' || intent.lane === 'out_of_scope')
    ) {
      const reply = await this.conversationalReply(
        intent.subtype,
        input.authorization.role,
        input.abortSignal,
        question,
        input.selectedModuleId,
      );
      // «Otra consulta» a secas dentro de una conversación: la siguiente
      // pregunta debe empezar una conversación nueva, sin el tema anterior.
      if (
        reply.type === 'conversational' &&
        input.conversationId &&
        intent.lane === 'social' &&
        intent.subtype === 'ask_announcement' &&
        announcesNewTopic(question)
      ) {
        reply.data.startsNewTopic = true;
      }
      yield reply;
      return;
    }

    // «¿De qué trata la remuneración?»: panorama del tema con sus documentos
    // y un resumen corto de cada uno, en lugar de buscar una cita puntual. Una
    // propuesta aceptada que pide el panorama usa la misma ruta.
    const overview = await this.overviewReply(effectiveQuestion, {
      inConversation:
        Boolean(input.conversationId) || Boolean(acceptedQuestion),
      selectedModuleId: input.selectedModuleId,
    });
    if (overview) {
      yield overview;
      return;
    }

    let faqMemory = this.faqMemoryService.prepare(
      acceptedQuestion ?? input.question,
    );
    const withoutEvidence = (
      completion: Parameters<ChatService['completeWithoutEvidence']>[0],
    ) =>
      this.completeWithoutEvidence({
        ...completion,
        salaryQuestion:
          salaryQuestionProfile(effectiveQuestion).isSalaryQuestion,
      });

    // Primera consulta sin tema ni módulo elegido: se pide precisar el trámite
    // antes de buscar (tantas interpretaciones como procesos).
    if (
      !acceptedQuestion &&
      !input.conversationId &&
      !input.selectedModuleId &&
      isTopiclessQuestion(effectiveQuestion)
    ) {
      yield* this.askForTopic({
        abortSignal: input.abortSignal,
        faqMemory,
        question: input.question,
        userId: input.authorization.userId,
      });
      return;
    }

    // "Otra consulta: …" o "cambiando de tema…": la consulta se busca y se
    // responde en una conversación nueva, sin arrastrar el tema anterior.
    const explicitTopicChange =
      Boolean(input.conversationId) && announcesNewTopicWithSubject(question);
    const interpretTurn =
      this.turnInterpreter &&
      !acceptedQuestion &&
      !explicitTopicChange &&
      !isAffirmativeFollowUpAnswer(question) &&
      !refersToPreviouslyMentionedDocument(question) &&
      !asksForEvidenceProvenance(question) &&
      !sourceLocationRequestIn(question, { inConversation: true });
    const semanticSnapshot =
      interpretTurn &&
      input.conversationId &&
      this.historyGateway.getConversationSnapshot
        ? await this.historyGateway
            .getConversationSnapshot({
              conversationId: input.conversationId,
              limit: 2,
              userId: input.authorization.userId,
            })
            .catch(() => null)
        : null;
    const storedContext =
      prefetchedContext ??
      semanticSnapshot ??
      (input.conversationId
        ? await this.historyGateway.getConversationContext({
            characterLimit: MAX_CHAT_CONTEXT_CHARS,
            conversationId: input.conversationId,
            messageLimit: MAX_CHAT_CONTEXT_MESSAGES,
            userId: input.authorization.userId,
          })
        : null);
    const manuallyChangedModule = Boolean(
      storedContext &&
      input.selectedModuleId !== null &&
      input.selectedModuleId !== storedContext.selectedModuleId,
    );
    const continuesConversation = Boolean(
      storedContext && !manuallyChangedModule,
    );
    let startedNewConversation = !continuesConversation;
    let conversationContext: ChatContextMessage[] =
      continuesConversation && !explicitTopicChange
        ? (storedContext?.messages ?? [])
        : [];
    let selectedModuleId = continuesConversation
      ? (storedContext?.selectedModuleId ?? null)
      : input.selectedModuleId;
    let conversationId = continuesConversation ? input.conversationId : null;

    if (
      input.conversationId &&
      !acceptedQuestion &&
      asksForEvidenceProvenance(question) &&
      conversationContext.at(-1)?.role === 'no_evidence'
    ) {
      // El docente pregunta por el origen de una respuesta que no tuvo sustento.
      // Se explica la limitación sin citar un documento que no respalda la frase.
      yield {
        data: { message: provenanceAfterNoEvidenceMessage() },
        type: 'conversational',
      };
      return;
    }

    if (
      !selectedModuleId &&
      !conversationId &&
      requestsMagisterialRightsOrDuties(effectiveQuestion) &&
      !detectTopicIntent(effectiveQuestion) &&
      !salaryQuestionProfile(effectiveQuestion).isSalaryQuestion
    ) {
      const modules = await this.cachedModules().catch<ActiveChatModule[]>(
        () => [],
      );
      selectedModuleId =
        modules.find(
          (module) =>
            !module.parentModuleId &&
            normalizeSpanishText(module.name) === 'ley y reglamento',
        )?.id ?? null;
    }
    // El chat general se reconoce por la selección del cliente (sin módulo).
    // Cada turno identifica su tema; el módulo que un turno anterior hubiera
    // adoptado no convierte la conversación en un chat de módulo.
    // El chat general se reconoce por el módulo efectivo de la conversación. El
    // cliente omite `selectedModuleId` al continuar, así que no se puede usar
    // la entrada para decidir: un chat de módulo lo conserva desde el
    // historial y no debe degradarse a general.
    const generalChat = selectedModuleId === null;
    const explanation = jornadaClarificationExplanation(
      question,
      conversationContext.at(-1),
    );
    if (explanation) {
      if (input.abortSignal?.aborted) return;
      const turn = await this.historyGateway.beginTurn({
        conversationId,
        question: input.question,
        selectedModuleId,
        userId: input.authorization.userId,
      });
      yield {
        type: 'conversation',
        data: {
          conversationId: turn.conversationId,
          moduleId: selectedModuleId,
          startedNewConversation,
          userMessageId: turn.userMessageId,
        },
      };
      if (input.abortSignal?.aborted) return;
      const completed = await completeTurn({
        answer: explanation,
        conversationId: turn.conversationId,
        faqMemory,
        qualitySignals: [],
        replyRole: 'clarification',
        retrievalScope: detectRetrievalScope(question),
        sources: [],
        topRelevanceScore: null,
        unansweredReason: 'ambiguous_request',
        userId: input.authorization.userId,
        userMessageId: turn.userMessageId,
      });
      yield {
        type: 'clarification',
        data: { message: explanation, modules: [] },
      };
      yield {
        type: 'done',
        data: {
          conversationId: turn.conversationId,
          inReplyToMessageId: turn.userMessageId,
          messageId: completed.answerMessageId,
          provider: 'rule',
        },
      };
      return;
    }
    // Un módulo elegido sin documentación no puede sostener ninguna respuesta
    // normativa. La pregunta puede ser clara: el problema es la falta de
    // fuentes, no la intención. Se responde dentro del mismo chat y del mismo
    // módulo, sin buscar en otros temas, sin ofrecer redirecciones y sin pedir
    // una aclaración que no resolvería nada.
    const moduleCorpus = await this.moduleCorpusState(selectedModuleId);
    if (moduleCorpus && !moduleCorpus.documented) {
      if (input.abortSignal?.aborted) return;
      const turn = await this.historyGateway.beginTurn({
        conversationId,
        question:
          acceptedQuestion && startedNewConversation
            ? effectiveQuestion
            : input.question,
        selectedModuleId,
        userId: input.authorization.userId,
      });
      yield {
        data: {
          conversationId: turn.conversationId,
          moduleId: selectedModuleId,
          startedNewConversation,
          userMessageId: turn.userMessageId,
        },
        type: 'conversation',
      };
      yield* withoutEvidence({
        abortSignal: input.abortSignal,
        conversationId: turn.conversationId,
        faqMemory,
        message: moduleWithoutDocumentsMessage(
          moduleCorpus.name,
          effectiveQuestion,
        ),
        retrievalScope: detectRetrievalScope(effectiveQuestion),
        topRelevanceScore: null,
        userId: input.authorization.userId,
        userMessageId: turn.userMessageId,
      });
      return;
    }
    let interpretedFollowUp = false;
    let specializedAnchor: string | null = null;
    if (interpretTurn && continuesConversation) {
      const previous =
        semanticSnapshot?.lastQuestion ||
        conversationContext.findLast((message) => message.role === 'user')
          ?.content;
      const answersClarification =
        conversationContext.at(-1)?.role === 'clarification';
      const suppliesDetail = suppliesTurnDetail(question);
      const needsContext =
        needsTurnAntecedent(question) ||
        (answersClarification && suppliesDetail);
      const declaredFactors = salaryQuestionProfile(question);
      const salaryDetail =
        suppliesDetail &&
        (answersClarification ||
          declaredFactors.jornadaHours !== null ||
          declaredFactors.scale !== null ||
          declaredFactors.condition !== null ||
          declaredFactors.role !== null);
      // Estos resolutores conservan las declaraciones de varios turnos.
      const specializedContinuation =
        previous &&
        ((isMedicalLeaveQuestion(previous) &&
          (needsContext || suppliesDetail)) ||
          (salaryDetail && salaryQuestionProfile(previous).isSalaryQuestion));
      if (specializedContinuation) {
        // El literal sigue siendo el mensaje visible. La próxima lectura
        // conserva el tema aunque el último mensaje solo diga «Profesor».
        specializedAnchor = `${previous} ${question}`.slice(
          0,
          MAX_CONTEXT_MESSAGE_CHARS,
        );
        if (semanticSnapshot && conversationId)
          conversationContext = (
            await this.historyGateway.getConversationContext({
              characterLimit: MAX_CHAT_CONTEXT_CHARS,
              conversationId,
              messageLimit: MAX_CHAT_CONTEXT_MESSAGES,
              userId: input.authorization.userId,
            })
          ).messages;
      } else {
        const interpretation =
          needsContext && previous
            ? await this.turnInterpreter?.interpret(
                previous,
                question,
                input.abortSignal,
              )
            : null;
        input.abortSignal?.throwIfAborted();
        if (needsContext && interpretation?.kind !== 'follow_up') {
          yield* this.askForTopic({
            abortSignal: input.abortSignal,
            conversationId,
            faqMemory,
            message:
              '¿A qué trámite o situación te refieres? Indícame también el cargo o la condición, si cambia tu consulta.',
            question: input.question,
            selectedModuleId,
            userId: input.authorization.userId,
          });
          return;
        }
        if (interpretation?.kind === 'follow_up') {
          effectiveQuestion = interpretation.question;
          interpretedFollowUp = true;
          faqMemory = this.faqMemoryService.prepare(effectiveQuestion);
        }
        // El turno previo ya no es una fuente ni una entrada adicional.
        conversationContext = [];
      }
    }
    const detectedIntent = generalChat
      ? detectTopicIntent(effectiveQuestion)
      : null;
    let topicIntent =
      detectedIntent &&
      !(
        salaryQuestionProfile(effectiveQuestion).isSalaryQuestion &&
        detectedIntent.id !== 'rural-allocation'
      )
        ? detectedIntent
        : null;
    const acceptedChain = acceptedQuestion
      ? acceptedFollowUpChain(conversationContext)
      : null;
    if (acceptedChain) {
      conversationContext = conversationContext.slice(acceptedChain.startIndex);
    }
    const priorUserQuestions = conversationContext
      .filter(
        (message, index) =>
          message.role === 'user' &&
          !(acceptedChain && isAffirmativeFollowUpAnswer(message.content)) &&
          !jornadaClarificationExplanation(
            message.content,
            conversationContext[index - 1],
          ),
      )
      .map((message) => message.content);
    let selectedModuleName: string | null = null;
    if (selectedModuleId) {
      try {
        selectedModuleName =
          (await this.cachedModules())
            .find((module) => module.id === selectedModuleId)
            ?.name?.trim() ?? null;
      } catch {
        selectedModuleName = null;
      }
    }
    const legalModule = isLegalModuleName(selectedModuleName);
    const legalCrossModule = Boolean(
      legalModule &&
      (isLegalQuestion(effectiveQuestion) ||
        priorUserQuestions.some((prior) => isLegalQuestion(prior))),
    );
    const currentTopic = generalChat
      ? detectedIntent
      : detectTopicIntent(effectiveQuestion);
    const medicalApplicability =
      !acceptedQuestion &&
      !legalCrossModule &&
      (!currentTopic || currentTopic.id === 'medical-leave') &&
      !salaryQuestionProfile(effectiveQuestion).isSalaryQuestion &&
      detectRetrievalScope(effectiveQuestion) === 'current' &&
      !exactDocumentReferencesIn(effectiveQuestion).length &&
      !sourceLocationRequestIn(effectiveQuestion, {
        inConversation: continuesConversation,
      })
        ? resolveMedicalLeaveApplicability(
            [...priorUserQuestions, effectiveQuestion],
            (userQuestion) =>
              isMedicalLeaveQuestion(userQuestion) &&
              detectRetrievalScope(userQuestion) === 'current' &&
              !exactDocumentReferencesIn(userQuestion).length &&
              !salaryQuestionProfile(userQuestion).isSalaryQuestion,
          )
        : null;
    if (generalChat && medicalApplicability)
      topicIntent = medicalLeaveTopicIntent(medicalApplicability);
    // Una pregunta sin tema tampoco se responde como seguimiento: si ni la
    // consulta actual ni las anteriores nombran un proceso, hay tantas
    // interpretaciones como temas y corresponde pedir precisión. Cubre el
    // reintento tras un fallo (la segunda pregunta idéntica llegaba con la
    // conversación vacía y el contexto la resolvía como si tuviera tema).
    if (
      !acceptedQuestion &&
      !selectedModuleId &&
      isTopiclessQuestion(effectiveQuestion) &&
      !priorUserQuestions.some((prior) =>
        hasTopicTerm(normalizeSpanishText(prior)),
      )
    ) {
      yield* this.askForTopic({
        abortSignal: input.abortSignal,
        conversationId,
        faqMemory,
        question: input.question,
        userId: input.authorization.userId,
      });
      return;
    }
    const documentFollowUp =
      continuesConversation &&
      refersToPreviouslyMentionedDocument(effectiveQuestion);
    const lastDocumentAnswer = documentFollowUp
      ? [...conversationContext]
          .reverse()
          .find(
            (message) =>
              message.role === 'assistant' &&
              /\b(?:documento|fuente|norma|resoluci[oó]n|anexo)\b/iu.test(
                message.content,
              ),
          )
      : null;
    // La propuesta aceptada suele usar deícticos («estos cargos»): se entrega
    // solo su cola (donde está la propuesta) para resolver la referencia sin
    // arrastrar cifras o factores salariales del resto de la respuesta. Las
    // consultas salariales previas solo se pasan aparte si el turno sigue
    // siendo salarial.
    const acceptedAnswer = acceptedQuestion
      ? [...conversationContext]
          .reverse()
          .find((message) => message.role !== 'user')
      : null;
    // La propuesta aceptada exige contexto para resolver deícticos, pero no es
    // una declaración salarial: los factores solo se heredan si la consulta
    // efectiva continúa realmente ese hilo. La misma lista se usa para
    // recuperar y para redactar, sin que el RAG vuelva a heredar por su cuenta.
    const forceSalaryContext =
      Boolean(lastDocumentAnswer) ||
      conversationContext.at(-1)?.role === 'clarification';
    // Responder una aclaración no es un tema nuevo: conserva el contexto que
    // permitió precisarlo. Una intención propia y autocontenida sí inicia tema.
    const answersPendingClarification =
      conversationContext.at(-1)?.role === 'clarification';
    const standaloneIntent =
      Boolean(topicIntent) &&
      !acceptedQuestion &&
      !lastDocumentAnswer &&
      !answersPendingClarification;
    // Una intención temática propia (reasignación, incapacidad, ruralidad,
    // ascenso, auxiliares, PAD o racionalización) inicia un tema nuevo: no
    // hereda jornada, vínculo, escala ni cargo de la consulta salarial anterior.
    const inheritedSalaryQuestions = standaloneIntent
      ? []
      : salaryQuestionsForTurn({
          acceptedQuestion,
          effectiveQuestion,
          forceSalaryContext,
          priorUserQuestions,
        });
    const personalSalary = standaloneIntent
      ? false
      : hasPersonalSalaryContext(effectiveQuestion, priorUserQuestions);
    // El contexto de recuperación conserva el tema, no la consulta salarial,
    // cuando el turno actual no es salarial. Así un pedido de documentos no
    // arrastra «cuánto gana un docente» a la búsqueda vectorial.
    const salaryRetrievalRequest =
      salaryQuestionProfile(effectiveQuestion).isSalaryQuestion ||
      inheritedSalaryQuestions.length > 0;
    const retrievalTopicContext =
      standaloneIntent || medicalApplicability
        ? []
        : salaryRetrievalRequest
          ? priorUserQuestions
          : priorUserQuestions.filter(
              (prior) => !salaryQuestionProfile(prior).isSalaryQuestion,
            );
    // Las ofertas ya aceptadas aportan el trámite que falta en el «sí».
    // Conservamos la primera de la cadena y las más recientes dentro del
    // límite de contexto, separadas de lo que realmente declaró el docente.
    const previousOffers = acceptedChain?.questions ?? [];
    const relatedOffers = [
      ...new Set([...previousOffers.slice(0, 1), ...previousOffers.slice(-2)]),
    ].filter(
      (prior) =>
        salaryRetrievalRequest ||
        !salaryQuestionProfile(prior).isSalaryQuestion,
    );
    const proposalLead = previousOffers.length
      ? acceptedAnswer?.content
          .trim()
          .split(/\n\s*\n/u, 1)[0]
          ?.slice(0, 500)
      : undefined;
    const followUpContext = [
      ...(acceptedAnswer && refersBack(effectiveQuestion)
        ? [
            `Propuesta aceptada: ${acceptedFollowUpContext(acceptedAnswer.content)}`,
          ]
        : proposalLead
          ? [`Respuesta anterior: ${proposalLead}`]
          : []),
      ...relatedOffers,
    ];
    const retrievalContext =
      lastDocumentAnswer && !acceptedAnswer
        ? [
            ...retrievalTopicContext,
            `Respuesta anterior: ${lastDocumentAnswer.content.slice(0, 2000)}`,
          ]
        : retrievalTopicContext;
    const forceContext =
      Boolean(acceptedQuestion) ||
      Boolean(lastDocumentAnswer) ||
      conversationContext.at(-1)?.role === 'clarification' ||
      inheritedSalaryQuestions.length > 0;
    const selectedTopicContext = this.internalTopicContext(selectedModuleId);
    const retrieval = await this.ragService.retrieve(
      effectiveQuestion,
      selectedModuleId,
      retrievalContext,
      {
        abortSignal: input.abortSignal,
        forceContext,
        ...(medicalApplicability ? { medicalApplicability } : {}),
        ...(legalModule
          ? {
              legalModule: true,
              legalCrossModule: true,
              selectedModuleName,
            }
          : {}),
        ...(topicIntent ? { topicIntent } : {}),
        ...(personalSalary ? { personalSalary: true } : {}),
        ...(followUpContext.length ? { followUpContext } : {}),
        ...(acceptedQuestion
          ? { salaryContextQuestions: inheritedSalaryQuestions }
          : {}),
      },
    );
    // La respuesta a una aclaración no repite la consulta salarial: el perfil
    // hereda los factores que la persona ya declaró en los turnos previos.
    const salaryQuestion = withInheritedSalaryFactors(
      effectiveQuestion,
      inheritedSalaryQuestions,
    );

    if (input.abortSignal?.aborted) return;

    const retrievalScope = detectRetrievalScope(effectiveQuestion);
    // Un panorama salarial no exige una cifra en la evidencia: una norma que
    // dice de qué depende la remuneración del cargo ya permite responder lo
    // que consta y explicar qué monto falta. Sin evidencia del tema, la
    // aclaración sigue siendo la salida correcta.
    const broadSalaryAnswerTurn =
      (retrieval.kind === 'ambiguous' ||
        retrieval.kind === 'evidence' ||
        retrieval.kind === 'topic_change') &&
      !personalSalary &&
      isBroadSalaryQuestion(salaryQuestion) &&
      hasSalaryPanoramaEvidence(
        retrieval.sources,
        retrievalScope,
        salaryQuestion,
      );
    const salaryProfileForTurn = salaryQuestionProfile(salaryQuestion);
    // La RIM de primera escala con jornada y vínculo expresos tiene una regla
    // aritmética comprobable. También en un caso personal se responde con esa
    // extracción, sin dejar que el modelo mezcle una tabla de contratados.
    const deterministicFirstScaleSalary =
      salaryProfileForTurn.isSalaryQuestion &&
      salaryProfileForTurn.condition === 'nombrado' &&
      salaryProfileForTurn.role === 'docente' &&
      salaryProfileForTurn.scale === '1' &&
      (salaryProfileForTurn.jornadaHours !== null || !personalSalary);
    const deterministicRemunerationTopic =
      isAscensoRemunerationQuestion(salaryQuestion) ||
      isRuralPadronQuestion(salaryQuestion) ||
      isRuralAllocationQuestion(salaryQuestion) ||
      isPayrollReviewQuestion(salaryQuestion);

    // Los botones de temas que antes acompañaban a la aclaración se conservan en
    // la respuesta: el panorama salarial no debe dejar la conversación sin una
    // ruta sugerida. Con una intención temática clara no se ofrecen módulos
    // alternativos: la persona ya expresó qué proceso consulta.
    const broadSalaryModules =
      broadSalaryAnswerTurn && !topicIntent
        ? recommendedModules(
            retrieval.kind === 'ambiguous' ? retrieval.modules : null,
            retrieval.sources,
          )
        : [];

    const sourceBelongsToModule = (
      source: RetrievedChunk,
      moduleId: string,
    ): boolean =>
      (source.moduleIds ?? []).includes(moduleId) ||
      Boolean(
        source.moduleAssociations?.some(
          (association) =>
            (source.moduleIds ?? []).includes(association.rootModuleId) &&
            (association.rootModuleId === moduleId ||
              association.submoduleId === moduleId),
        ),
      );

    // La Ley y su Reglamento pueden estar en submódulos distintos del mismo
    // módulo legal: ambas fuentes pertenecen al ámbito elegido aunque su id no
    // coincida con el del módulo seleccionado.
    const legalConversationScope = Boolean(
      selectedModuleId && isLegalModuleName(selectedModuleName),
    );
    const legalSources =
      legalConversationScope && retrieval.kind !== 'no_evidence'
        ? retrieval.sources.filter((source) =>
            (source.moduleNames ?? []).some((name) => isLegalModuleName(name)),
          )
        : [];
    const scopedSources: readonly RetrievedChunk[] =
      legalSources.length > 0
        ? legalSources
        : retrieval.kind === 'no_evidence'
          ? []
          : retrieval.sources;
    const sourceBelongsToConversation = (source: RetrievedChunk): boolean =>
      sourceBelongsToModule(source, selectedModuleId ?? '') ||
      (legalConversationScope &&
        (source.moduleNames ?? []).some((name) => isLegalModuleName(name)));

    if (
      retrieval.kind === 'topic_change' &&
      !continuesConversation &&
      !selectedModuleId
    ) {
      conversationId = null;
      conversationContext = [];
      startedNewConversation = true;
      selectedModuleId = retrieval.resolvedModule.id;
    } else if (
      retrieval.kind === 'evidence' &&
      !selectedModuleId &&
      retrieval.resolvedModule &&
      !conversationId &&
      !topicIntent &&
      retrieval.sources.length > 0 &&
      retrieval.sources.every((source) =>
        sourceBelongsToModule(source, retrieval.resolvedModule?.id ?? ''),
      )
    ) {
      // Solo una conversación NUEVA adopta el módulo detectado, y solo cuando
      // toda la evidencia recuperada vive en ese módulo. Si hay fuentes de otros
      // módulos, adoptarlo convertiría el chat general en una conversación
      // "del módulo" y la compuerta defensiva cerraría una respuesta válida.
      selectedModuleId = retrieval.resolvedModule.id;
    }

    const outOfConversationScope = Boolean(
      selectedModuleId &&
      (((retrieval.kind === 'ambiguous' ||
        retrieval.kind === 'evidence' ||
        retrieval.kind === 'topic_change') &&
        scopedSources.some((source) => !sourceBelongsToConversation(source))) ||
        (retrieval.kind === 'topic_change' &&
          retrieval.resolvedModule.id !== selectedModuleId &&
          !(
            legalConversationScope &&
            isLegalModuleName(retrieval.resolvedModule.name)
          ))),
    );

    // Una consulta abierta en un módulo no encierra a la persona: si la
    // respuesta está en otro módulo, se responde igual y la conversación
    // permanece en el módulo elegido, con su historial y su encabezado.
    // Las fuentes cruzadas se marcan para el contrato de persistencia.
    const crossModuleAnswer =
      outOfConversationScope &&
      retrieval.kind === 'topic_change' &&
      retrieval.sources.length > 0;
    // La persistencia comprueba la pertenencia exacta al módulo. Las fuentes de
    // submódulos hermanos siguen siendo del mismo ámbito para la respuesta,
    // pero deben marcarse como cruzadas para no violar ese contrato.
    const crossModulePersistence =
      Boolean(selectedModuleId) &&
      retrieval.kind !== 'no_evidence' &&
      retrieval.sources.some(
        (source) => !sourceBelongsToModule(source, selectedModuleId ?? ''),
      );
    // P2: la respuesta con evidencia de otro módulo conserva la conversación
    // en el módulo elegido y mantiene sus fuentes marcadas como cruzadas. No se
    // ofrece el módulo de la evidencia como botón ni se añade la nota de
    // "encontré esto en ...": el PO pidió que no parezca que se sale del chat.
    // Los únicos módulos sugeridos son los del panorama salarial.
    const suggestionModules = broadSalaryModules;
    const withSuggestion = (answer: string): string => answer;

    const turn = await this.historyGateway.beginTurn({
      conversationId,
      // Si la propuesta aceptada abre una conversación nueva (cambio de tema),
      // el turno nuevo guarda la consulta efectiva; un «sí» aislado no tendría
      // contexto en el historial. Dentro de la misma conversación se conserva
      // exactamente lo que escribió la persona.
      question:
        acceptedQuestion && startedNewConversation
          ? effectiveQuestion
          : input.question,
      // TD-006: en la misma conversación el mensaje visible sigue siendo el
      // "sí" literal, pero la pregunta efectiva es la que se responde y la que
      // debe aparecer en `last_question` y en la cola sin sustento.
      effectiveQuestion:
        (acceptedQuestion && !startedNewConversation) || interpretedFollowUp
          ? effectiveQuestion
          : specializedAnchor,
      selectedModuleId,
      userId: input.authorization.userId,
    });

    const relatedModule =
      retrieval.kind === 'evidence' || retrieval.kind === 'topic_change'
        ? retrieval.resolvedModule
        : null;
    const relatedSubmodule =
      (retrieval.kind === 'evidence' || retrieval.kind === 'topic_change') &&
      relatedModule
        ? resolveDetectedSubmodule(retrieval.sources, relatedModule.id)
        : null;

    // Una respuesta con fuentes cruzadas no puede declarar un único módulo
    // detectado: `private.validate_consultation_answer_routing` exige que
    // TODAS las fuentes citadas pertenezcan a ese módulo raíz y falla con
    // 23503 (409 para la persona) cuando vienen de módulos distintos. La
    // conversación conserva el módulo elegido; solo se omite la etiqueta.
    const detectedModuleId = crossModulePersistence
      ? null
      : (relatedModule?.id ?? null);
    const detectedSubmoduleId = crossModulePersistence
      ? null
      : (relatedSubmodule?.id ?? null);

    yield {
      data: {
        conversationId: turn.conversationId,
        moduleId: selectedModuleId,
        startedNewConversation,
        userMessageId: turn.userMessageId,
      },
      type: 'conversation',
    };

    if (input.abortSignal?.aborted) return;

    // La respuesta puede venir de otro módulo: se conserva y se responde en la
    // misma pantalla. Abrir el chat en un módulo no debe impedir consultar el
    // resto de la documentación.
    //
    // Solo queda cerrado el estado defensivo en que la recuperación acotada
    // devuelve fuentes de otro ámbito sin un cambio de tema declarado: no se
    // emiten fuentes fuera del módulo de la conversación. Una ambigüedad o una
    // falta de evidencia siguen su ruta normal (precisión o insuficiencia).
    if (
      outOfConversationScope &&
      retrieval.kind === 'evidence' &&
      !crossModuleAnswer
    ) {
      yield* withoutEvidence({
        abortSignal: input.abortSignal,
        conversationId: turn.conversationId,
        faqMemory,
        message:
          'Esta conversación está limitada al módulo seleccionado y no encontré allí evidencia para esta consulta. Para revisar otro módulo, selecciónalo en un chat nuevo.',
        retrievalScope,
        topRelevanceScore: retrieval.topRelevanceScore,
        userId: input.authorization.userId,
        userMessageId: turn.userMessageId,
      });
      return;
    }

    // CR-08 (punto 4): «dame el enlace», «¿en qué página…?», «¿en qué minuto…?».
    // Se responde de forma determinista —sin invocar al proveedor— con la
    // identidad, la página física y la referencia enlazable de las fuentes ya
    // recuperadas: el modelo negaba una capacidad que la interfaz sí ofrece
    // (OBS-007) y una pregunta por «minuto» de un PDF no se corregía (OBS-012).
    // Corre antes de las aclaraciones: quien pide dónde está el documento no
    // está preguntando un monto ni una causal.
    if (
      (retrieval.kind === 'evidence' || retrieval.kind === 'topic_change') &&
      !deterministicFirstScaleSalary
    ) {
      const locationRequest = sourceLocationRequestIn(effectiveQuestion, {
        inConversation: continuesConversation,
      });
      // «Página 24 de la RVM»: se responden solo los fragmentos que cubren esa
      // página. Si la recuperación no trajo ninguno, la consulta sigue su flujo
      // normal: no se promete una ubicación que no se pudo verificar.
      const locationSources =
        locationRequest?.page !== undefined
          ? retrieval.sources.filter((source) =>
              coversPage(source, locationRequest.page!),
            )
          : retrieval.sources;
      if (locationRequest && locationSources.length) {
        const citations = toCitationBundle(
          locationSources,
          selectedModuleId,
          relatedModule,
          relatedSubmodule,
        );
        const message = sourceLocationMessage({
          asksMinute: locationRequest.asksMinute,
          ...(locationRequest.page !== undefined
            ? { page: locationRequest.page }
            : {}),
          sources: locationSources,
        });
        if (message) {
          if (input.abortSignal?.aborted) return;
          const finalMessage = withSuggestion(message);
          const completed = await completeTurn({
            answer: finalMessage,
            conversationId: turn.conversationId,
            faqMemory,
            detectedModuleId,
            detectedSubmoduleId,
            qualitySignals: [],
            replyRole: 'assistant',
            retrievalScope,
            sources: citations.inputs,
            topRelevanceScore: retrieval.topRelevanceScore,
            unansweredReason: null,
            userId: input.authorization.userId,
            userMessageId: turn.userMessageId,
          });
          yield { data: { sources: citations.sources }, type: 'sources' };
          yield { data: { text: finalMessage }, type: 'token' };
          yield {
            data: {
              conversationId: turn.conversationId,
              inReplyToMessageId: turn.userMessageId,
              messageId: completed.answerMessageId,
              ...(suggestionModules.length
                ? { modules: suggestionModules }
                : {}),
              provider: 'rule',
            },
            type: 'done',
          };
          return;
        }
      }
    }

    const hasReviewedAdministrativeContext =
      !medicalApplicability &&
      !legalCrossModule &&
      retrievalScope === 'current' &&
      !exactDocumentReferencesIn(effectiveQuestion).length &&
      (retrieval.kind === 'evidence' || retrieval.kind === 'topic_change') &&
      reviewedAdministrativeContext(
        effectiveQuestion,
        retrieval.sources,
        priorUserQuestions.at(-1),
      ) !== null;
    if (
      hasReviewedAdministrativeContext ||
      (medicalApplicability &&
        (retrieval.kind !== 'no_evidence' ||
          (!retrieval.missingExactReferences?.length &&
            !retrieval.incompleteExactReferences?.length)))
    ) {
      const reviewed =
        retrieval.kind !== 'no_evidence'
          ? medicalApplicability
            ? verifiedMedicalLeaveAnswer(
                medicalApplicability,
                retrieval.sources,
              )
            : reviewedAdministrativeAnswer(
                effectiveQuestion,
                retrieval.sources,
                priorUserQuestions.at(-1),
              )
          : null;
      if (!reviewed) {
        yield* withoutEvidence({
          abortSignal: input.abortSignal,
          conversationId: turn.conversationId,
          faqMemory,
          message: hasReviewedAdministrativeContext
            ? 'No pude verificar las disposiciones completas para responder este trámite.'
            : medicalApplicability?.intent === 'unsupported'
              ? 'No puedo confirmar ese supuesto con las disposiciones disponibles sobre descanso médico.'
              : 'No encontré disposiciones completas para confirmar ese trámite en el régimen consultado.',
          retrievalScope,
          topRelevanceScore: retrieval.topRelevanceScore,
          userId: input.authorization.userId,
          userMessageId: turn.userMessageId,
        });
        return;
      }
      const citations = toCitationBundle(
        reviewed.sources,
        selectedModuleId,
        relatedModule,
        relatedSubmodule,
      );
      const quality = evaluateAnswerCitationQualityDetails(
        reviewed.answer,
        reviewed.sources,
      );
      if (input.abortSignal?.aborted) return;
      const finalReviewedAnswer = withSuggestion(reviewed.answer);
      const completed = await completeTurn({
        answer: finalReviewedAnswer,
        conversationId: turn.conversationId,
        faqMemory,
        detectedModuleId,
        detectedSubmoduleId,
        qualitySignals: quality.signals,
        qualityExcerpts: quality.excerpts,
        replyRole: 'assistant',
        retrievalScope,
        sources: citations.inputs,
        topRelevanceScore: retrieval.topRelevanceScore,
        unansweredReason: null,
        userId: input.authorization.userId,
        userMessageId: turn.userMessageId,
      });
      if (input.abortSignal?.aborted) return;
      yield { type: 'sources', data: { sources: citations.sources } };
      if (input.abortSignal?.aborted) return;
      yield { type: 'token', data: { text: finalReviewedAnswer } };
      if (input.abortSignal?.aborted) return;
      yield {
        type: 'done',
        data: {
          conversationId: turn.conversationId,
          inReplyToMessageId: turn.userMessageId,
          messageId: completed.answerMessageId,
          ...(suggestionModules.length ? { modules: suggestionModules } : {}),
          provider: 'rule',
        },
      };
      return;
    }

    if (retrieval.kind === 'no_evidence') {
      // Sin sustento no se consulta al modelo: cualquier orientación factual
      // sin fuentes sería indistinguible de una alucinación. Para una norma
      // nombrada, la negativa repite únicamente su identidad; para un pedido
      // aparentemente ajeno se usa la plantilla conversacional existente.
      const unrelated =
        !input.conversationId &&
        !selectedModuleId &&
        !hasEducationalSignal(effectiveQuestion);
      const intentState = topicIntent
        ? await this.topicIntentModuleState(topicIntent)
        : null;
      const intentMessage =
        topicIntent && intentState
          ? topicIntentWithoutEvidenceMessage(
              topicIntent,
              intentState.documented,
            )
          : undefined;
      let message: string | undefined;
      if (legalCrossModule) {
        message = legalEvidenceGapMessage(effectiveQuestion);
      } else if (retrieval.incompleteExactReferences?.length) {
        message = incompleteExactReferencesMessage(
          retrieval.incompleteExactReferences,
        );
      } else if (retrieval.missingExactReferences?.length) {
        message = missingExactReferencesMessage(
          retrieval.missingExactReferences,
        );
      } else if (intentMessage) {
        // La intención ya está identificada: la falta es documental y se
        // explica por tema, sin pedir una aclaración ni ofrecer módulos.
        message = intentMessage;
      } else if (selectedModuleId && moduleCorpus?.name) {
        // Dentro de un módulo la falta de evidencia se explica con su nombre:
        // el tema ya está elegido y no corresponde pedir el trámite ni sugerir
        // otros módulos. El módulo sí tiene corpus; lo que falta es un
        // documento que trate esta consulta.
        message = moduleEvidenceGapMessage(
          moduleCorpus.name,
          effectiveQuestion,
          retrievalScope,
        );
      } else if (unrelated) {
        message = salaryQuestionProfile(effectiveQuestion).isSalaryQuestion
          ? salaryInsufficiencyMessage()
          : buildConversationalReply('unrelated_no_evidence');
      }
      yield* withoutEvidence({
        abortSignal: input.abortSignal,
        conversationId: turn.conversationId,
        faqMemory,
        message: salaryQuestionProfile(effectiveQuestion).isSalaryQuestion
          ? salaryInsufficiencyMessage()
          : message,
        retrievalScope,
        topRelevanceScore: retrieval.topRelevanceScore,
        userId: input.authorization.userId,
        userMessageId: turn.userMessageId,
      });
      return;
    }

    if (retrieval.kind === 'ambiguous') {
      // Una consulta salarial general no se bloquea por la sola ambigüedad de
      // ruta: si la evidencia trata la remuneración del cargo, se responde con
      // el panorama y sus condiciones, aunque falte la cifra. La aclaración se
      // reserva para el caso propio o cuando la evidencia recuperada no trata
      // el tema consultado.
      if (!broadSalaryAnswerTurn) {
        // La ambigüedad identifica rutas posibles, pero no demuestra que alguno
        // de sus extractos sea aplicable al caso. No se muestran citas ni
        // fuentes hasta que la persona precise la condición que permite
        // responder.
        const directReferences = exactDocumentReferencesIn(effectiveQuestion);
        const ambiguityReferences = directReferences.length
          ? directReferences
          : forceContext
            ? (priorUserQuestions
                .filter((prior) => isTeacherRequirementsQuestion(prior))
                .reverse()
                .map(exactDocumentReferencesIn)
                .find((references) => references.length > 0) ?? [])
            : [];
        const contextualClarification =
          causalClarificationFor(effectiveQuestion, retrieval.sources) ??
          salaryClarificationFor(
            salaryQuestion,
            retrieval.sources,
            personalSalary,
          ) ??
          requirementsClarificationFor(
            effectiveQuestion,
            retrieval.sources,
            ambiguityReferences,
          );
        const message =
          contextualClarification?.message ??
          ambiguityMessage(effectiveQuestion, retrieval.modules);
        if (input.abortSignal?.aborted) return;
        const completed = await completeTurn({
          answer: message,
          conversationId: turn.conversationId,
          faqMemory,
          detectedModuleId: null,
          detectedSubmoduleId: null,
          qualitySignals: [],
          replyRole: 'clarification',
          retrievalScope,
          sources: [],
          topRelevanceScore: retrieval.topRelevanceScore,
          unansweredReason: 'ambiguous_request',
          userId: input.authorization.userId,
          userMessageId: turn.userMessageId,
        });
        yield {
          data: { message, modules: retrieval.modules },
          type: 'clarification',
        };
        yield {
          data: {
            conversationId: turn.conversationId,
            inReplyToMessageId: turn.userMessageId,
            messageId: completed.answerMessageId,
            provider: 'rule',
          },
          type: 'done',
        };
        return;
      }
    }

    // El turno tiene evidencia, pero puede depender de un dato que la persona no
    // dio y que la propia evidencia demuestra que cambia el resultado: la causal
    // de una reasignación o el factor que decide entre dos cifras vigentes. En
    // ese caso se pide una sola precisión (sin mostrar cifras ni fuentes) en vez
    // de responder con un subconjunto como si fuera la regla general.
    if (retrieval.kind === 'evidence' || retrieval.kind === 'topic_change') {
      const clarification =
        causalClarificationFor(effectiveQuestion, retrieval.sources) ??
        salaryClarificationFor(
          salaryQuestion,
          retrieval.sources,
          personalSalary,
        );
      if (clarification) {
        if (input.abortSignal?.aborted) return;
        const completed = await completeTurn({
          answer: clarification.message,
          conversationId: turn.conversationId,
          faqMemory,
          detectedModuleId: null,
          detectedSubmoduleId: null,
          qualitySignals: [],
          replyRole: 'clarification',
          retrievalScope,
          sources: [],
          topRelevanceScore: retrieval.topRelevanceScore,
          unansweredReason: 'ambiguous_request',
          userId: input.authorization.userId,
          userMessageId: turn.userMessageId,
        });
        yield {
          data: { message: clarification.message, modules: [] },
          type: 'clarification',
        };
        yield {
          data: {
            conversationId: turn.conversationId,
            inReplyToMessageId: turn.userMessageId,
            messageId: completed.answerMessageId,
            provider: 'rule',
          },
          type: 'done',
        };
        return;
      }
    }

    // O03: cuando la recuperación trae una escala salarial verificable, la tabla
    // se construye desde la fuente —no se le pide al modelo que la reescriba—.
    // El renderizador extractivo ya pone `[n]` en cada fila; conviene por igual
    // a preguntas generales y personales. Si no puede atribuir la cifra, se
    // devuelve `null` y el turno sigue su ruta generativa normal.
    const extractiveSalary = salaryProfileForTurn.isSalaryQuestion
      ? buildExtractiveSalaryAnswer(
          retrieval.sources,
          salaryQuestion,
          retrievalScope,
        )
      : null;
    // Solo se adelanta el renderizador extractivo cuando produjo una tabla con
    // filas citadas: es el caso O03 (escalas tabuladas). Una respuesta extractiva
    // en prosa no debe saltarse la precisión ni la validación del flujo normal.
    const extractiveHasVerifiedTable = Boolean(
      extractiveSalary?.answer.includes('| --- |') &&
      /\[\d+\]/u.test(extractiveSalary.answer),
    );
    const useExtractiveSalary =
      extractiveHasVerifiedTable ||
      broadSalaryAnswerTurn ||
      deterministicFirstScaleSalary ||
      deterministicRemunerationTopic;
    const responseSources = useExtractiveSalary
      ? (extractiveSalary?.sources ?? [])
      : [...scopedSources];
    const citations = toCitationBundle(
      responseSources,
      selectedModuleId,
      relatedModule,
      relatedSubmodule,
      crossModuleAnswer || crossModulePersistence,
    );

    // Las cifras, períodos y condiciones de un panorama general no se
    // reformulan con texto generado. Esta respuesta muestra la tabla o las
    // unidades verificadas que recuperó el RAG y la cita creada por el
    // servidor, para no convertir una remuneración mensual en anual ni
    // extenderla a otro cargo o sector. Cuando la evidencia no permite
    // siquiera atribuir un enunciado al cargo, se cierra sin evidencia: el
    // contrato de persistencia no admite una respuesta «assistant» sin fuente.
    // P1: «quién decide cuántas horas me tocan» se responde desde el fragmento
    // verificado. El texto generado tendía a extendir la regla y era retenido
    // por la protección administrativa; aquí solo se enuncia lo que dice el
    // documento, con la cita creada por el servidor.
    const hoursDecisionAnswer = salaryProfileForTurn.isSalaryQuestion
      ? null
      : buildTeachingHoursDecisionAnswer(effectiveQuestion, scopedSources);

    // Paso 3: respuestas extractivas para requisitos docentes y remoción del
    // cargo. Solo se emiten si un fragmento verificado dice expresamente el
    // contenido; se rechaza la encargatura, que no regula ninguno de los dos.
    const requirementsQuestion =
      isTeacherRequirementsQuestion(effectiveQuestion);
    const needsCoverage =
      !salaryProfileForTurn.isSalaryQuestion &&
      (requirementsQuestion || isRemovalQuestion(effectiveQuestion));
    const coverageSources =
      needsCoverage && scopedSources.length > 1
        ? await this.ragService.resolveCoverageOrdinals(
            scopedSources,
            input.abortSignal,
          )
        : scopedSources;
    const coverageAnswer = needsCoverage
      ? (requirementsQuestion
          ? verifiedTeacherRequirementsAnswer
          : verifiedRemovalAnswer)(effectiveQuestion, coverageSources)
      : null;
    if (needsCoverage && !coverageAnswer) {
      yield* withoutEvidence({
        abortSignal: input.abortSignal,
        conversationId: turn.conversationId,
        faqMemory,
        message: requirementsQuestion
          ? 'Los pasajes disponibles no permiten confirmar los requisitos para el ámbito docente que consulta.'
          : 'Los pasajes disponibles no permiten confirmar la medida ni las condiciones aplicables al cargo que consulta.',
        retrievalScope,
        topRelevanceScore: retrieval.topRelevanceScore,
        userId: input.authorization.userId,
        userMessageId: turn.userMessageId,
      });
      return;
    }
    if (coverageAnswer) {
      if (input.abortSignal?.aborted) return;
      const coverageCitations = toCitationBundle(
        [...coverageAnswer.sources],
        selectedModuleId,
        relatedModule,
        relatedSubmodule,
        crossModuleAnswer || crossModulePersistence,
      );
      const finalAnswer = withSuggestion(coverageAnswer.answer);
      const completed = await completeTurn({
        answer: finalAnswer,
        conversationId: turn.conversationId,
        faqMemory,
        detectedModuleId,
        detectedSubmoduleId,
        qualitySignals: [],
        replyRole: 'assistant',
        retrievalScope,
        sources: coverageCitations.inputs,
        topRelevanceScore: retrieval.topRelevanceScore,
        unansweredReason: null,
        userId: input.authorization.userId,
        userMessageId: turn.userMessageId,
      });
      yield { data: { sources: coverageCitations.sources }, type: 'sources' };
      yield { data: { text: finalAnswer }, type: 'token' };
      yield {
        data: {
          conversationId: turn.conversationId,
          inReplyToMessageId: turn.userMessageId,
          messageId: completed.answerMessageId,
          ...(suggestionModules.length ? { modules: suggestionModules } : {}),
          provider: 'rule',
        },
        type: 'done',
      };
      return;
    }

    if (hoursDecisionAnswer) {
      if (input.abortSignal?.aborted) return;
      const hoursCitations = toCitationBundle(
        [...hoursDecisionAnswer.sources],
        selectedModuleId,
        relatedModule,
        relatedSubmodule,
        crossModuleAnswer || crossModulePersistence,
      );
      const finalAnswer = withSuggestion(hoursDecisionAnswer.answer);
      const completed = await completeTurn({
        answer: finalAnswer,
        conversationId: turn.conversationId,
        faqMemory,
        detectedModuleId,
        detectedSubmoduleId,
        qualitySignals: [],
        replyRole: 'assistant',
        retrievalScope,
        sources: hoursCitations.inputs,
        topRelevanceScore: retrieval.topRelevanceScore,
        unansweredReason: null,
        userId: input.authorization.userId,
        userMessageId: turn.userMessageId,
      });
      yield { data: { sources: hoursCitations.sources }, type: 'sources' };
      yield { data: { text: finalAnswer }, type: 'token' };
      yield {
        data: {
          conversationId: turn.conversationId,
          inReplyToMessageId: turn.userMessageId,
          messageId: completed.answerMessageId,
          ...(suggestionModules.length ? { modules: suggestionModules } : {}),
          provider: 'rule',
        },
        type: 'done',
      };
      return;
    }

    if (useExtractiveSalary) {
      if (input.abortSignal?.aborted) return;
      if (!extractiveSalary) {
        yield* withoutEvidence({
          abortSignal: input.abortSignal,
          conversationId: turn.conversationId,
          faqMemory,
          message: isPayrollReviewQuestion(salaryQuestion)
            ? 'No puedo confirmar con los fragmentos recuperados los pasos y condiciones para reclamar esa diferencia. No sería seguro darte un procedimiento sin sustento suficiente.'
            : 'No tengo un monto que pueda atribuir con seguridad a ese cargo o sector. Para no darte una cifra equivocada, prefiero no inventarla.',
          modules: broadSalaryModules,
          retrievalScope,
          topRelevanceScore: retrieval.topRelevanceScore,
          userId: input.authorization.userId,
          userMessageId: turn.userMessageId,
        });
        return;
      }
      const finalAnswer = withSuggestion(extractiveSalary.answer);
      const completed = await completeTurn({
        answer: finalAnswer,
        conversationId: turn.conversationId,
        faqMemory,
        detectedModuleId,
        detectedSubmoduleId,
        qualitySignals: [],
        replyRole: 'assistant',
        retrievalScope,
        sources: citations.inputs,
        topRelevanceScore: retrieval.topRelevanceScore,
        unansweredReason: null,
        userId: input.authorization.userId,
        userMessageId: turn.userMessageId,
      });
      yield { data: { sources: citations.sources }, type: 'sources' };
      yield { data: { text: finalAnswer }, type: 'token' };
      yield {
        data: {
          conversationId: turn.conversationId,
          inReplyToMessageId: turn.userMessageId,
          messageId: completed.answerMessageId,
          ...(suggestionModules.length ? { modules: suggestionModules } : {}),
          provider: 'rule',
        },
        type: 'done',
      };
      return;
    }

    // La ausencia de una modificación expresa no puede salir del modelo como
    // una «vigencia confirmada». Esta ruta conserva las fuentes revisadas,
    // pero entrega una conclusión limitada y reproducible antes de transmitir
    // cualquier token generado.
    const noChangesMessage = noIdentifiedChangesMessage(
      effectiveQuestion,
      retrieval.sources,
    );
    if (noChangesMessage) {
      if (input.abortSignal?.aborted) return;
      const finalNoChangesMessage = withSuggestion(noChangesMessage);
      const completed = await completeTurn({
        answer: finalNoChangesMessage,
        conversationId: turn.conversationId,
        faqMemory,
        detectedModuleId,
        detectedSubmoduleId,
        qualitySignals: [],
        replyRole: 'assistant',
        retrievalScope,
        sources: citations.inputs,
        topRelevanceScore: retrieval.topRelevanceScore,
        unansweredReason: null,
        userId: input.authorization.userId,
        userMessageId: turn.userMessageId,
      });
      yield { data: { sources: citations.sources }, type: 'sources' };
      yield { data: { text: finalNoChangesMessage }, type: 'token' };
      yield {
        data: {
          conversationId: turn.conversationId,
          inReplyToMessageId: turn.userMessageId,
          messageId: completed.answerMessageId,
          ...(suggestionModules.length ? { modules: suggestionModules } : {}),
          provider: 'rule',
        },
        type: 'done',
      };
      return;
    }

    const preparedTopicContext = crossModuleAnswer
      ? null
      : await selectedTopicContext;
    const topicContext =
      preparedTopicContext?.moduleId === selectedModuleId
        ? preparedTopicContext
        : null;

    // Las fuentes se emiten junto con el primer fragmento real de la respuesta:
    // si el modelo declara que ninguna fuente responde (marca de «sin
    // sustento»), el turno se cierra como «sin evidencia» y el usuario nunca ve
    // una tabla de «documentos que sustentan» que no sustentan nada.
    const marker = new NoSupportMarkerFilter();
    // Una cita agrupada («[1, 2]») se reescribe como citas individuales
    // («[1][2]») sin cortar una cita a medias: retiene el corchete abierto
    // hasta que cierra.
    const citator = new CitationGroupNormalizer(retrieval.sources.length);
    // The citation gate only recognizes references; it is not legal validation.
    // Every grounded answer stays buffered through all existing checks.
    let leadIn = '';
    let citationSeen = false;
    let declined = false;
    let answer = '';
    let cutByLength = false;
    let finishReason: string | null = null;
    // Se reserva el espacio del aviso de corte para que lo transmitido y lo
    // guardado coincidan exactamente y nunca superen MAX_RAG_ANSWER_CHARS.
    const truncationNote = `\n\n${RAG_TRUNCATION_NOTE}`;
    const answerCap = MAX_RAG_ANSWER_CHARS - truncationNote.length;
    const takePiece = (text: string): string => {
      // Truncado con gracia (M6): al llegar al tope de longitud se cierra el
      // turno con lo generado, sin lanzar 503 a mitad del stream.
      const remaining = answerCap - answer.length;
      const piece = text.length > remaining ? text.slice(0, remaining) : text;
      if (text.length > remaining) cutByLength = true;
      answer += piece;
      return piece;
    };

    // Una respuesta salarial sustentada en tablas se retiene hasta comprobar
    // que cada importe quedó asociado a su fila. Si el modelo mezcla una
    // jornada o un vínculo, se sustituye por una precisión en vez de mostrar
    // una cifra equivocada. El panorama sin monto también se retiene: es la
    // única forma de impedir que una cifra inventada llegue a la pantalla
    // cuando ninguna fuente trae un importe que la respalde.
    const salaryProfile = salaryQuestionProfile(salaryQuestion);

    // Solo cuenta una cita a una fuente entregada: un año entre corchetes
    // ([2012]) o una fuente inventada no sustentan la respuesta.
    const cites = (text: string) =>
      citesAnySource(text, retrieval.sources.length);
    for await (const token of this.answerGateway.generate({
      abortSignal: input.abortSignal,
      conversationContext,
      onFinish: (reason) => {
        finishReason = reason;
      },
      question:
        acceptedQuestion || interpretedFollowUp
          ? effectiveQuestion
          : input.question,
      sources: retrieval.sources,
      selectedModuleName,
      topicContext,
    })) {
      if (input.abortSignal?.aborted) return;

      const visible = citator.push(marker.push(token));
      if (!citationSeen) {
        leadIn += visible;
        if (marker.partialSupport && !cites(leadIn)) {
          declined = true;
          break;
        }
        if (!cites(leadIn)) {
          if (leadIn.length >= answerCap) {
            leadIn = leadIn.slice(0, answerCap);
            cutByLength = true;
            break;
          }
          continue;
        }
        citationSeen = true;
        takePiece(leadIn);
        leadIn = '';
        if (cutByLength) break;
        continue;
      }
      if (!visible) continue;
      takePiece(visible);
      if (cutByLength) break;
    }

    if (input.abortSignal?.aborted) return;

    const ending = marker.finish();
    const tail = `${citator.push(ending.tail)}${citator.flush()}`;
    const unstreamed = citationSeen ? '' : `${leadIn}${tail}`;
    // Fail-closed (punto 4): una respuesta que no cita ninguna fuente no puede
    // demostrar de dónde sale —suele ser una negativa («Lo siento, las fuentes
    // no mencionan…») o la marca mal escrita— y se cierra como «sin
    // evidencia». Ningún texto factual se ha emitido todavía.
    const whole = `${answer}${citationSeen ? tail : unstreamed}`;
    if (
      ending.noSupport ||
      declined ||
      (whole.trim() !== '' && !cites(whole))
    ) {
      // Una negativa del modelo a dar una cifra no debe convertirse en «sin
      // evidencia» si las fuentes sí contienen remuneración general. Se pide
      // la condición decisiva en lugar de ocultar el panorama disponible.
      const salaryGeneralEvidence =
        salaryProfile.isSalaryQuestion &&
        hasGeneralSalaryEvidence(retrieval.sources, retrievalScope);
      const refusedSalary =
        salaryGeneralEvidence &&
        /\b(?:no ser[ií]a responsable|no puedo darte una cifra|no tengo acceso|no encontr[eé] (?:una cifra|informaci[oó]n))/iu.test(
          whole,
        );
      if (refusedSalary) {
        const message =
          salaryClarificationFor(effectiveQuestion, retrieval.sources, true)
            ?.message ?? salaryEvidenceClarificationMessage();
        const completed = await completeTurn({
          answer: message,
          conversationId: turn.conversationId,
          faqMemory,
          detectedModuleId: null,
          detectedSubmoduleId: null,
          qualitySignals: [],
          replyRole: 'clarification',
          retrievalScope,
          sources: [],
          topRelevanceScore: retrieval.topRelevanceScore,
          unansweredReason: 'ambiguous_request',
          userId: input.authorization.userId,
          userMessageId: turn.userMessageId,
        });
        yield { data: { message, modules: [] }, type: 'clarification' };
        yield {
          data: {
            conversationId: turn.conversationId,
            inReplyToMessageId: turn.userMessageId,
            messageId: completed.answerMessageId,
            provider: 'rule',
          },
          type: 'done',
        };
        return;
      }
      yield* withoutEvidence({
        abortSignal: input.abortSignal,
        conversationId: turn.conversationId,
        faqMemory,
        message: salaryProfile.isSalaryQuestion
          ? salaryInsufficiencyMessage()
          : undefined,
        retrievalScope,
        topRelevanceScore: retrieval.topRelevanceScore,
        userId: input.authorization.userId,
        userMessageId: turn.userMessageId,
      });
      return;
    }
    // Retain every grounded generation, including the normalized final tail.
    answer = whole;

    const normalizedAnswer = withoutUncitedEditorialSuffix(
      answer.trim(),
      retrieval.sources.length,
    );
    if (!normalizedAnswer) {
      throw new ServiceUnavailableException(
        'The RAG answer provider returned no answer.',
      );
    }

    // Una respuesta cortada por su extensión se avisa en lenguaje llano en vez
    // de mostrarse (y guardarse) como si estuviera completa. En un panorama
    // salarial, las filas «Campo: valor» se convierten en tabla aunque el
    // modelo haya ignorado la instrucción de formato.
    // La cita de cada lista se coloca en la frase que la introduce cuando el
    // modelo la dejó al final del mensaje o tras la última viñeta. Las
    // respuestas salariales conservan su formato validado.
    const withBlockCitations = salaryProfile.isSalaryQuestion
      ? normalizedAnswer
      : placeBlockCitations(normalizedAnswer, retrieval.sources);
    // Las citas añadidas no pueden empujar la respuesta guardada por encima del
    // tope que la base acepta (el espacio del aviso de corte ya está reservado).
    const placedAnswer =
      withBlockCitations.length + truncationNote.length <= MAX_RAG_ANSWER_CHARS
        ? withBlockCitations
        : normalizedAnswer;
    let finalAnswer = salaryProfile.isSalaryQuestion
      ? formatSalaryBulletsAsTable(normalizedAnswer)
      : placedAnswer;
    const truncated = cutByLength || finishReason === 'length';
    if (truncated) {
      // El corte por caracteres ya respeta su tope exacto (M6). El corte del
      // proveedor puede dejar media palabra o un numeral a medias, así que se
      // cierra en el último límite legítimo. El panorama salarial ya se
      // formateó como tabla y se conserva íntegro.
      finalAnswer = `${
        !cutByLength
          ? cleanTruncatedAnswer(finalAnswer, {
              isSalaryQuestion: salaryProfile.isSalaryQuestion,
            })
          : finalAnswer
      }${truncationNote}`;
    }

    const citedSources = citedIndexes(finalAnswer)
      .map((rank) => retrieval.sources[rank - 1])
      .filter((source): source is RetrievedChunk => Boolean(source));
    const hasRelatedContinuation = retrieval.sources.some(
      (source) =>
        startsWithQualification(source) &&
        citedSources.some(
          (rule) =>
            rule.chunkId !== source.chunkId &&
            rule.documentVersionId === source.documentVersionId,
        ),
    );
    const validationSources = hasRelatedContinuation
      ? await this.ragService.resolveCoverageOrdinals(
          retrieval.sources,
          input.abortSignal,
        )
      : retrieval.sources;
    if (
      hasContradictedCitedClaim(finalAnswer, validationSources, true) ||
      hasUnsupportedAdministrativeInference(effectiveQuestion, finalAnswer)
    ) {
      yield* withoutEvidence({
        abortSignal: input.abortSignal,
        conversationId: turn.conversationId,
        faqMemory,
        message:
          'La fuente recuperada trata esta consulta, pero no permite confirmar ese detalle sin extender una regla más allá de lo que dice el documento. Para no darte una orientación incorrecta, necesito evidencia que lo establezca expresamente.',
        retrievalScope,
        topRelevanceScore: retrieval.topRelevanceScore,
        userId: input.authorization.userId,
        userMessageId: turn.userMessageId,
      });
      return;
    }

    // La validación salarial de una tabla se hace antes de emitir el texto
    // retenido. Si el importe no coincide con su fila, se pide la condición
    // decisiva en vez de mostrar una cifra que podría ser de otra jornada.
    const salaryFinding = assessSalaryAnswerCoverage(
      finalAnswer,
      retrieval.sources,
      salaryQuestion,
    );
    const salaryRowFinding = salaryRowMismatch(
      finalAnswer,
      retrieval.sources,
      salaryQuestion,
    );
    const specialAllocationExempt =
      salaryProfile.isSalaryQuestion && salaryProfile.asksSpecialAllocation;
    if (
      (salaryProfile.isSalaryQuestion ||
        needsAdministrativeAnswerSafety(effectiveQuestion)) &&
      !specialAllocationExempt &&
      (salaryRowFinding || salaryFinding)
    ) {
      // Si el panorama se habilitó sin ningún importe en las fuentes y el modelo
      // aun así escribió una cifra, no se pide un factor que no puede resolverlo:
      // se declara que los documentos tratan el tema pero no traen el monto.
      const noSalaryAmountEvidence = !retrieval.sources.some((source) =>
        hasAmount(source.chunkContent),
      );
      const message =
        broadSalaryAnswerTurn && noSalaryAmountEvidence
          ? 'Los documentos disponibles tratan la remuneración del cargo consultado, pero no incluyen el monto. Para no darte una cifra equivocada, prefiero no inventarla. ¿Quieres que te explique qué regla sí consta?'
          : (salaryClarificationFor(effectiveQuestion, retrieval.sources, true)
              ?.message ?? salaryEvidenceClarificationMessage());
      const completed = await completeTurn({
        answer: message,
        conversationId: turn.conversationId,
        faqMemory,
        detectedModuleId: null,
        detectedSubmoduleId: null,
        qualitySignals: [],
        replyRole: 'clarification',
        retrievalScope,
        sources: [],
        topRelevanceScore: retrieval.topRelevanceScore,
        unansweredReason: 'ambiguous_request',
        userId: input.authorization.userId,
        userMessageId: turn.userMessageId,
      });
      yield {
        data: { message, modules: [] },
        type: 'clarification',
      };
      yield {
        data: {
          conversationId: turn.conversationId,
          inReplyToMessageId: turn.userMessageId,
          messageId: completed.answerMessageId,
          provider: 'rule',
        },
        type: 'done',
      };
      return;
    }
    // La calidad se evalúa sobre la respuesta, sin el aviso de corte (que no
    // lleva citas y marcaría toda respuesta cortada para revisión) y sin la
    // cola incompleta que pudo dejar el proveedor.
    const reviewAnswer = truncated
      ? finalAnswer.slice(0, -truncationNote.length)
      : finalAnswer;
    const citationQuality = evaluateAnswerCitationQualityDetails(
      truncated
        ? cleanTruncatedAnswer(reviewAnswer, {
            isSalaryQuestion: salaryProfile.isSalaryQuestion,
          })
        : reviewAnswer,
      retrieval.sources,
      { reviewUnverified: true },
    );
    const qualityExcerpts: Partial<Record<CitationQualitySignal, string>> = {
      ...citationQuality.excerpts,
    };
    const qualitySignals = new Set<string>(citationQuality.signals);
    if (marker.partialSupport) qualitySignals.add('support_partial');
    // Una respuesta salarial que presente un importe como sueldo o remuneración
    // citando solo un concepto adicional (asignación, bono, gratificación) se
    // marca para revisión humana: pudo tomar una cifra que no es la general.
    // Se revisa el contenido generado también si se preguntó por la finalidad
    // de una norma: el modelo puede introducir un importe que no se le pidió.
    if (
      salaryFinding &&
      !(salaryProfile.isSalaryQuestion && salaryProfile.asksSpecialAllocation)
    ) {
      qualitySignals.add('support_partial');
      qualityExcerpts.support_partial ??= salaryFinding.excerpt;
    }
    // CR-07 (punto 4): una tabla solo se sostiene con una cita válida por fila.
    // Si alguna fila no cita ninguna fuente entregada —o si la tabla excede el
    // tope de filas y no se pintará entera—, la interfaz la mostrará como texto
    // y el caso queda señalado para revisión humana.
    const unsupportedRows = unsupportedTableRows(
      finalAnswer,
      retrieval.sources.length,
    );
    if (unsupportedRows.length) {
      qualitySignals.add('support_partial');
      qualityExcerpts.support_partial ??= unsupportedRows[0];
    }
    if (retrieval.topRelevanceScore < this.matchThreshold() + 0.05) {
      qualitySignals.add('low_confidence');
    }

    finalAnswer = withSuggestion(finalAnswer);
    const completed = await completeTurn({
      answer: finalAnswer,
      conversationId: turn.conversationId,
      faqMemory,
      detectedModuleId,
      detectedSubmoduleId,
      qualityExcerpts,
      qualitySignals: [...qualitySignals],
      replyRole: 'assistant',
      retrievalScope,
      sources: citations.inputs,
      topRelevanceScore: retrieval.topRelevanceScore,
      unansweredReason: null,
      userId: input.authorization.userId,
      userMessageId: turn.userMessageId,
    });
    // Checks and persistence finish before exposing factual content.
    input.abortSignal?.throwIfAborted();
    yield { data: { sources: citations.sources }, type: 'sources' };
    if (input.abortSignal?.aborted) return;
    yield { data: { text: finalAnswer }, type: 'token' };
    if (input.abortSignal?.aborted) return;
    yield {
      data: {
        conversationId: turn.conversationId,
        inReplyToMessageId: turn.userMessageId,
        messageId: completed.answerMessageId,
        ...(suggestionModules.length ? { modules: suggestionModules } : {}),
        provider: 'openai',
      },
      type: 'done',
    };
  }

  /**
   * Genera la respuesta del modo asesor. `orientation` es una consulta del
   * ámbito; `out_of_scope`, un pedido ajeno o de información interna (el
   * modelo la abre con la marca). `null` si el proveedor falla o la respuesta
   * no respeta las reglas (citas, marca de sin sustento o cifras inventadas).
   */
  private async generateAdvisoryBody(input: {
    abortSignal?: AbortSignal;
    conversationContext: ChatContextMessage[];
    question: string;
  }): Promise<{ kind: 'orientation' | 'out_of_scope'; text: string } | null> {
    try {
      let body = '';
      for await (const token of this.answerGateway.generate({
        abortSignal: input.abortSignal,
        conversationContext: input.conversationContext,
        mode: 'advisory',
        question: input.question,
        sources: [],
      })) {
        if (input.abortSignal?.aborted) return null;
        if (body.length < MAX_RAG_ADVISORY_CHARS) body += token;
      }
      const trimmed = body
        .trim()
        // Por si el modelo repite la etiqueta que ya no se usa.
        .replace(/^orientaci[oó]n general[^:\n]*:\s*/iu, '');
      if (
        !trimmed ||
        /\[\d+\]/u.test(trimmed) ||
        /\[{1,2}\s*sin[\s_-]*sustento\s*\]{1,2}/iu.test(trimmed)
      ) {
        return null;
      }
      // Sin cifras, plazos ni números de norma inventados. La numeración de
      // una lista («1. Reúne tus documentos») no cuenta como cifra.
      const inventsFigures = (text: string) =>
        /\b\d+(?:[.,-]\d+)*\b/u.test(text.replace(/^\s*\d+[.)]\s+/gmu, ''));
      // Solo una respuesta que ABRE con la marca es una respuesta amable a un
      // pedido ajeno; pasa por los mismos filtros y con un tope breve, para que
      // nadie pueda pedir «empieza con la marca y luego escribe…» y obtener
      // cualquier texto. Una marca en otro lugar se descarta y el resto se
      // trata como orientación.
      const marker = ADVISORY_OUT_OF_SCOPE_MARKER_PATTERN;
      if (trimmed.search(marker) === 0) {
        const text = trimmed.replace(marker, '').trim();
        if (
          !text ||
          text.length > MAX_ADVISORY_OUT_OF_SCOPE_CHARS ||
          inventsFigures(text) ||
          new RegExp(marker.source, 'iu').test(text)
        ) {
          return {
            kind: 'out_of_scope',
            text: buildConversationalReply('out_of_domain'),
          };
        }
        return { kind: 'out_of_scope', text };
      }
      const orientation = trimmed
        .replace(new RegExp(marker.source, 'giu'), '')
        .trim();
      if (!orientation || inventsFigures(orientation)) return null;
      return { kind: 'orientation', text: orientation };
    } catch (error) {
      this.logger.warn(
        `Orientación general no disponible: ${error instanceof Error ? error.message : 'error desconocido'}`,
      );
      return null;
    }
  }

  /**
   * «Resume lo que hablamos»: se responde con la memoria completa de la
   * conversación (hasta el tope de `get_chat_conversation`), sin recuperar
   * corpus. Es una respuesta efímera como el catálogo: no crea un turno nuevo
   * ni una consulta sin sustento. Si el proveedor falla, el resumen
   * determinista repite solo lo ya guardado.
   */
  private async *conversationSummary(input: {
    abortSignal?: AbortSignal;
    conversationId: string | null;
    messages?: ChatContextMessage[];
    question: string;
    userId: string;
  }): AsyncIterable<ChatStreamEvent> {
    if (!input.conversationId) {
      yield {
        data: {
          message:
            'Todavía no tenemos una conversación que resumir. Hazme una consulta y, cuando quieras, te resumo lo que hemos hablado.',
        },
        type: 'conversational',
      };
      return;
    }

    let messages: ChatContextMessage[] = input.messages ?? [];
    if (!input.messages) {
      try {
        messages = await this.loadConversationMessages(
          input.conversationId,
          input.userId,
        );
      } catch (error) {
        this.logger.warn(
          `No se pudo leer la conversación para resumirla: ${
            error instanceof Error ? error.message : 'error desconocido'
          }`,
        );
        yield {
          data: {
            message:
              'No pude recuperar el historial de esta conversación en este momento. Inténtalo de nuevo en unos segundos.',
          },
          type: 'conversational',
        };
        return;
      }
    }

    const hasUserMessage = messages.some((message) => message.role === 'user');
    const summary = hasUserMessage
      ? await this.generateConversationSummary(
          input.question,
          messages,
          input.abortSignal,
        )
      : null;
    const fallback = buildDeterministicConversationSummary(messages);
    yield {
      data: {
        message: summary ?? fallback,
      },
      type: 'conversational',
    };
  }

  /**
   * Historial completo para el resumen. `getConversationMessages` es opcional
   * para adaptadores antiguos; en ese caso se usa el contexto acotado.
   */
  private async loadConversationMessages(
    conversationId: string,
    userId: string,
  ): Promise<ChatContextMessage[]> {
    if (this.historyGateway.getConversationMessages) {
      return this.historyGateway.getConversationMessages({
        conversationId,
        limit: CHAT_CONVERSATION_MESSAGE_LIMIT,
        userId,
      });
    }
    const context = await this.historyGateway.getConversationContext({
      characterLimit: MAX_CHAT_CONTEXT_CHARS,
      conversationId,
      messageLimit: MAX_CHAT_CONTEXT_MESSAGES,
      userId,
    });
    return context.messages;
  }

  /** Resumen generado y comprobado; `null` activa el respaldo determinista. */
  private async generateConversationSummary(
    question: string,
    messages: ChatContextMessage[],
    abortSignal?: AbortSignal,
  ): Promise<string | null> {
    try {
      let summary = '';
      let finishReason: string | null = null;
      for await (const token of this.answerGateway.generate({
        abortSignal,
        conversationContext: messages,
        mode: 'summary',
        onFinish: (reason) => {
          finishReason = reason;
        },
        question,
        sources: [],
      })) {
        if (abortSignal?.aborted) return null;
        if (summary.length < MAX_RAG_SUMMARY_CHARS + 500) summary += token;
      }
      // Un resumen cortado por tokens no se presenta como completo.
      if (finishReason === 'length') return null;
      return groundedConversationSummary(summary, messages);
    } catch (error) {
      this.logger.warn(
        `Resumen de la conversación no disponible: ${
          error instanceof Error ? error.message : 'error desconocido'
        }`,
      );
      return null;
    }
  }

  /** Explica la identidad y el alcance del sistema con el proveedor de IA. */
  private async *answerAboutSystem(input: {
    abortSignal?: AbortSignal;
    conversationContext: ChatContextMessage[];
    question: string;
  }): AsyncIterable<ChatStreamEvent> {
    let answer = '';
    try {
      for await (const token of this.answerGateway.generate({
        abortSignal: input.abortSignal,
        conversationContext: input.conversationContext,
        mode: 'advisory',
        question: input.question,
        sources: [],
        systemPromptOverride: buildSystemInfoSystemPrompt(),
      })) {
        if (input.abortSignal?.aborted) return;
        if (answer.length < 1_200) answer += token;
      }
    } catch {
      answer = '';
      this.logger.warn(
        'System info unavailable; using deterministic fallback.',
      );
    }
    const clean = answer
      .replace(ADVISORY_OUT_OF_SCOPE_MARKER_PATTERN, '')
      .trim();
    const normalizedForSafety = normalizeSpanishText(clean);
    const inventsNormativeData =
      /\[\d+\]/u.test(clean) ||
      /\b(?:resolucion|articulo|numeral)\b/u.test(normalizedForSafety);
    yield {
      data: {
        message: clean && !inventsNormativeData ? clean : SYSTEM_INFO_FALLBACK,
      },
      type: 'conversational',
    };
  }

  /** Cierra el turno como «sin evidencia»: mensaje claro, sin fuentes. */
  private async *completeWithoutEvidence(input: {
    abortSignal?: AbortSignal;
    conversationId: string;
    faqMemory: ReturnType<FaqMemoryService['prepare']>;
    message?: string;
    modules?: ResolvedModule[];
    retrievalScope: RetrievalScope;
    salaryQuestion?: boolean;
    topRelevanceScore: number | null;
    userId: string;
    userMessageId: string;
  }): AsyncIterable<ChatStreamEvent> {
    const generic =
      !input.message || input.message.startsWith('Por ahora no encontré');
    const base =
      generic && input.salaryQuestion
        ? salaryInsufficiencyMessage()
        : (input.message ?? noEvidenceMessage(input.retrievalScope));
    const message = base;
    input.abortSignal?.throwIfAborted();
    const completed = await this.historyGateway.completeTurn({
      answer: message,
      conversationId: input.conversationId,
      faqMemory: input.faqMemory,
      detectedModuleId: null,
      detectedSubmoduleId: null,
      qualitySignals: [],
      replyRole: 'no_evidence',
      retrievalScope: input.retrievalScope,
      sources: [],
      topRelevanceScore: input.topRelevanceScore,
      unansweredReason: 'insufficient_evidence',
      userId: input.userId,
      userMessageId: input.userMessageId,
    });
    input.abortSignal?.throwIfAborted();
    yield { data: { message }, type: 'no_evidence' };
    yield {
      data: {
        conversationId: input.conversationId,
        inReplyToMessageId: input.userMessageId,
        messageId: completed.answerMessageId,
        ...(input.modules?.length ? { modules: input.modules } : {}),
        provider: 'rule',
      },
      type: 'done',
    };
  }

  /** Respuesta amable efímera; la capacidad y el anuncio listan los temas reales. */
  private async conversationalReply(
    kind: ConversationalReplyKind,
    role: AuthorizationContext['role'],
    abortSignal?: AbortSignal,
    question?: string,
    selectedModuleId?: string | null,
  ): Promise<ChatStreamEvent> {
    // Pedido ajeno («¿cómo preparo un arroz chaufa?»): respuesta amable que
    // menciona lo que pidió y reorienta. Sigue siendo efímera (sin turno ni
    // RAG). Si el proveedor falla o no lo trata como ajeno, plantilla fija.
    if (kind === 'out_of_domain' && question) {
      const friendly = await this.generateAdvisoryBody({
        abortSignal,
        conversationContext: [],
        question,
      });
      if (friendly?.kind === 'out_of_scope') {
        return { data: { message: friendly.text }, type: 'conversational' };
      }
    }
    // «¿De qué tienes información?»: documentos reales y preguntas sugeridas.
    // Si el catálogo falla, se responde sin lista de temas (texto determinista):
    // los temas se comprueban contra ese mismo catálogo, que acaba de fallar.
    let catalogFailed = false;
    if (
      (kind === 'catalog' || kind === 'document_catalog') &&
      this.catalogService
    ) {
      try {
        const catalog = await this.catalogService.reply(abortSignal, {
          question,
          selectedModuleId,
        });
        return {
          data: {
            message: catalog.message,
            documents: catalog.documents.map(toChatCatalogDocument),
            ...(catalog.suggestions.length
              ? { suggestions: catalog.suggestions }
              : {}),
          },
          type: 'conversational',
        };
      } catch (error) {
        catalogFailed = true;
        this.logger.warn(
          `Catálogo no disponible; se responde sin la lista de temas: ${error instanceof Error ? error.message : 'error desconocido'}`,
        );
      }
    }
    // «¿Puedo saber la página del MINEDU?»: enlaces verificados, sin RAG.
    if (kind === 'official_sites') {
      return {
        data: {
          message: buildConversationalReply(kind, {
            officialSites: officialSitesIn(
              normalizeSpanishText(question ?? ''),
            ),
          }),
        },
        type: 'conversational',
      };
    }
    const topics =
      !catalogFailed &&
      (kind === 'capabilities' ||
        kind === 'ask_announcement' ||
        kind === 'catalog' ||
        kind === 'document_catalog')
        ? (await this.activeTopics())?.map((topic) => topic.name)
        : undefined;
    return {
      data: { message: buildConversationalReply(kind, { role, topics }) },
      type: 'conversational',
    };
  }

  /**
   * Primera consulta sin tema ("¿Cuáles son los requisitos?"): se pide precisar
   * el trámite con los temas reales como opciones. Se guarda como aclaración
   * para que la respuesta del usuario ("de reasignación") conserve la pregunta.
   */
  private async *askForTopic(input: {
    abortSignal?: AbortSignal;
    conversationId?: string | null;
    faqMemory: ReturnType<FaqMemoryService['prepare']>;
    message?: string;
    question: string;
    selectedModuleId?: string | null;
    userId: string;
  }): AsyncIterable<ChatStreamEvent> {
    const selectedModuleId = input.selectedModuleId ?? null;
    const modules = selectedModuleId
      ? []
      : ((await this.activeTopics()) ?? []).slice(0, 8);
    input.abortSignal?.throwIfAborted();
    const turn = await this.historyGateway.beginTurn({
      conversationId: input.conversationId ?? null,
      question: input.question,
      selectedModuleId,
      userId: input.userId,
    });
    yield {
      data: {
        conversationId: turn.conversationId,
        moduleId: selectedModuleId,
        startedNewConversation: !input.conversationId,
        userMessageId: turn.userMessageId,
      },
      type: 'conversation',
    };
    const clarification = input.message ?? RAG_TOPIC_CLARIFICATION_MESSAGE;
    const message = modules.length
      ? `${clarification} También puedes elegir uno de estos temas.`
      : clarification;
    input.abortSignal?.throwIfAborted();
    const completed = await this.historyGateway.completeTurn({
      answer: message,
      conversationId: turn.conversationId,
      faqMemory: input.faqMemory,
      detectedModuleId: null,
      detectedSubmoduleId: null,
      qualitySignals: [],
      replyRole: 'clarification',
      retrievalScope: detectRetrievalScope(input.question),
      sources: [],
      topRelevanceScore: null,
      unansweredReason: 'ambiguous_request',
      userId: input.userId,
      userMessageId: turn.userMessageId,
    });
    yield { data: { message, modules }, type: 'clarification' };
    yield {
      data: {
        conversationId: turn.conversationId,
        inReplyToMessageId: turn.userMessageId,
        messageId: completed.answerMessageId,
        provider: 'rule',
      },
      type: 'done',
    };
  }

  /** Módulos raíz activos, en su orden; si la lista falla, la respuesta sigue sin ellos. */
  /** Módulos activos con caché corta: se consultan en cada turno. */
  private cachedModules(): Promise<ActiveChatModule[]> {
    if (this.modulesCache && this.modulesCache.expiresAt > Date.now()) {
      return this.modulesCache.promise;
    }
    const promise = this.historyGateway.listActiveModules();
    const entry = { expiresAt: Date.now() + MODULES_CACHE_MS, promise };
    this.modulesCache = entry;
    promise.catch(() => {
      if (this.modulesCache === entry) this.modulesCache = null;
    });
    return promise;
  }

  /**
   * Detiene una corrección ortográfica de baja certeza antes del RAG. El texto
   * literal sigue siendo el turno del docente; la propuesta solo se convierte
   * en consulta si la acepta con «sí».
   */
  private async *askForOrthographicClarification(input: {
    abortSignal?: AbortSignal;
    clarification: {
      originalWord: string;
      suggestions: readonly string[];
      suggestedQuestion: string | null;
    };
    conversationId: string | null;
    question: string;
    userId: string;
  }): AsyncIterable<ChatStreamEvent> {
    input.abortSignal?.throwIfAborted();
    const turn = await this.historyGateway.beginTurn({
      conversationId: input.conversationId,
      question: input.question,
      selectedModuleId: null,
      userId: input.userId,
    });
    yield {
      data: {
        conversationId: turn.conversationId,
        moduleId: null,
        startedNewConversation: !input.conversationId,
        userMessageId: turn.userMessageId,
      },
      type: 'conversation',
    };

    const suggestions = input.clarification.suggestions.map(
      (suggestion) => `«${suggestion}»`,
    );
    const proposal = suggestions.join(' o ');
    const message = input.clarification.suggestedQuestion
      ? [
          'Quiero asegurarme de entender tu consulta antes de buscar la información.',
          `La palabra «${input.clarification.originalWord}» podría referirse a ${proposal}.`,
          '',
          'Sugerencia:',
          `¿Te explico esta consulta: «${input.clarification.suggestedQuestion
            .trim()
            .replace(/^¿\s*/u, '')
            .replace(/[?!.]+\s*$/u, '')}»?`,
          'Si no es eso, escribe la palabra como prefieras y la revisamos juntos.',
        ].join('\n')
      : [
          'Quiero asegurarme de entender tu consulta antes de buscar la información.',
          `La palabra «${input.clarification.originalWord}» puede referirse a ${proposal}.`,
          'Para no adivinar entre esas opciones, ¿podrías escribir esa palabra de otra forma?',
        ].join('\n');
    input.abortSignal?.throwIfAborted();
    const completed = await this.historyGateway.completeTurn({
      answer: message,
      conversationId: turn.conversationId,
      faqMemory: this.faqMemoryService.prepare(input.question),
      detectedModuleId: null,
      detectedSubmoduleId: null,
      qualitySignals: [],
      replyRole: 'clarification',
      retrievalScope: detectRetrievalScope(input.question),
      sources: [],
      topRelevanceScore: null,
      unansweredReason: 'ambiguous_request',
      userId: input.userId,
      userMessageId: turn.userMessageId,
    });
    yield { data: { message, modules: [] }, type: 'clarification' };
    yield {
      data: {
        conversationId: turn.conversationId,
        inReplyToMessageId: turn.userMessageId,
        messageId: completed.answerMessageId,
        provider: 'rule',
      },
      type: 'done',
    };
  }

  /**
   * Panorama del tema si la pregunta lo pide («¿de qué trata…?», «¿qué
   * información tienes sobre…?»). Devuelve null para seguir con el RAG: sin
   * tema reconocible o sin documentos, la búsqueda normal decide.
   */
  private async overviewReply(
    question: string,
    context: {
      forceSelected?: boolean;
      inConversation: boolean;
      selectedModuleId: string | null;
    },
  ): Promise<ChatStreamEvent | null> {
    if (!this.catalogService) return null;
    const request = context.forceSelected
      ? { topic: null }
      : detectOverviewRequest(question);
    if (!request) return null;
    // «¿De qué trata?» a secas dentro de una conversación se refiere a lo
    // que se está hablando: lo resuelve el RAG con el contexto.
    if (!request.topic && context.inConversation) return null;
    try {
      const modules = await this.cachedModules();
      const module = request.topic
        ? matchTopicModule(request.topic, modules)
        : (modules.find((item) => item.id === context.selectedModuleId) ??
          null);
      if (!module) return null;
      const overview = await this.catalogService.moduleOverview({
        module,
        parent:
          modules.find((item) => item.id === module.parentModuleId) ?? null,
      });
      if (overview.scope === 'empty') return null;
      const suggestions = fallbackSuggestions(overview.documents);
      return {
        data: {
          message: overviewMessage(overview),
          ...(suggestions.length ? { suggestions } : {}),
        },
        type: 'conversational',
      };
    } catch (error) {
      this.logger.warn(
        `Panorama del tema no disponible: ${error instanceof Error ? error.message : 'error desconocido'}`,
      );
      return null;
    }
  }

  /** Prepara el contexto interno del tema sin devolver resúmenes al cliente. */
  async prepareModuleContext(moduleId: string): Promise<void> {
    if (!this.catalogService) {
      throw new ServiceUnavailableException({
        code: 'CHAT_CATALOG_UNAVAILABLE',
        message: 'El catálogo no está disponible.',
      });
    }
    const modules = await this.cachedModules();
    const module = modules.find((item) => item.id === moduleId);
    if (!module) {
      throw new NotFoundException({
        code: 'CHAT_MODULE_NOT_FOUND',
        message: 'El tema no existe o no está activo.',
      });
    }
    await this.catalogService.prepareModuleContext({
      module,
      parent: modules.find((item) => item.id === module.parentModuleId) ?? null,
      submodules: modules.filter((item) => item.parentModuleId === module.id),
    });
  }

  private async internalTopicContext(
    moduleId: string | null,
  ): Promise<InternalTopicContext | null> {
    if (!moduleId || !this.catalogService) return null;
    // La preparación es complementaria: una implementación antigua del
    // catálogo no debe impedir que el RAG responda con sus fuentes reales.
    if (typeof this.catalogService.internalTopicContext !== 'function') {
      return null;
    }
    try {
      const modules = await this.cachedModules();
      const module = modules.find((item) => item.id === moduleId);
      if (!module) return null;
      return await this.catalogService.internalTopicContext({
        module,
        parent:
          modules.find((item) => item.id === module.parentModuleId) ?? null,
        submodules: modules.filter((item) => item.parentModuleId === module.id),
      });
    } catch (error) {
      this.logger.warn(
        `No se pudo preparar el contexto interno del tema: ${
          error instanceof Error ? error.message : 'error desconocido'
        }`,
      );
      return null;
    }
  }

  /**
   * Cobertura del módulo que trata la intención detectada en el chat general.
   * `documented: false` solo cuando el catálogo confirma que no hay documentos;
   * `null` cuando no se puede comprobar, para no afirmar una ausencia falsa.
   */
  private async topicIntentModuleState(
    intent: TopicIntent,
  ): Promise<{ documented: boolean | null; name: string }> {
    try {
      const modules = await this.cachedModules();
      const wanted = normalizeSpanishText(intent.moduleName);
      const module = modules.find(
        (item) =>
          !item.parentModuleId && normalizeSpanishText(item.name) === wanted,
      );
      if (!module) return { documented: null, name: intent.moduleName };
      const state = await this.moduleCorpusState(module.id);
      return {
        documented: state ? state.documented : null,
        name: state?.name ?? module.name,
      };
    } catch (error) {
      this.logger.warn(
        `No se pudo comprobar el módulo de la intención: ${
          error instanceof Error ? error.message : 'error desconocido'
        }`,
      );
      return { documented: null, name: intent.moduleName };
    }
  }

  /**
   * Cobertura documental del módulo elegido. `documented: false` significa que
   * el catálogo —el mismo que exige documento aprobado, versión indexada y
   * módulo activo para poder citar— no tiene ningún documento para ese módulo
   * ni para su tema padre. `null` cuando no se puede comprobar (sin catálogo o
   * con la base caída): en ese caso decide la recuperación normal.
   */
  private async moduleCorpusState(
    moduleId: string | null,
  ): Promise<{ documented: boolean; name: string } | null> {
    if (!moduleId || !this.catalogService) return null;
    try {
      const modules = await this.cachedModules();
      const module = modules.find((item) => item.id === moduleId);
      const name = module?.name?.trim();
      if (!name) return null;
      const scope = new Set<string>([moduleId]);
      // Un subtema se apoya también en los documentos de su tema principal,
      // igual que el panorama del catálogo.
      if (module?.parentModuleId) scope.add(module.parentModuleId);
      const documents = await this.catalogService.availableDocuments();
      return {
        documented: documents.some((document) =>
          document.moduleIds.some((id) => scope.has(id)),
        ),
        name,
      };
    } catch (error) {
      this.logger.warn(
        `No se pudo comprobar la cobertura del módulo: ${
          error instanceof Error ? error.message : 'error desconocido'
        }`,
      );
      return null;
    }
  }

  /**
   * Temas raíz que se pueden consultar hoy: activos y con al menos un
   * documento aprobado e indexado (el catálogo ya exige vigencia, módulo activo
   * y versión indexada, igual que la búsqueda del RAG). Un módulo activo sin
   * corpus existe, pero no se anuncia: ofrecerlo promete una respuesta que
   * luego no tiene sustento. Si no se puede comprobar (sin catálogo o con la
   * base caída) no se anuncia ninguno: es mejor omitir la lista que prometer.
   */
  private async activeTopics(): Promise<ResolvedModule[] | undefined> {
    if (!this.catalogService) return undefined;
    try {
      const [modules, documents] = await Promise.all([
        this.cachedModules(),
        this.catalogService.availableDocuments(),
      ]);
      // `moduleIds` incluye el módulo enlazado y su padre: un documento de un
      // subtema da corpus al tema raíz.
      const withCorpus = new Set(
        documents.flatMap((document) => document.moduleIds),
      );
      return modules
        .filter(
          (module) =>
            module.parentModuleId === null && withCorpus.has(module.id),
        )
        .sort((left, right) => left.sortOrder - right.sortOrder)
        .map(({ id, name }) => ({ id, name }));
    } catch {
      return undefined;
    }
  }

  /** Umbral configurado; un valor fuera de [0, 1] se ignora (la validación de
   * entorno ya lo impide, pero el cálculo no debe depender de ello). */
  private matchThreshold(): number {
    const value = this.configService.get<number>('RAG_MATCH_THRESHOLD');
    return typeof value === 'number' && value >= 0 && value <= 1
      ? value
      : RAG_DEFAULT_MATCH_THRESHOLD;
  }

  private historyLimit(): number {
    return this.configService.get<number>('CHAT_HISTORY_LIMIT') ?? 20;
  }
}
