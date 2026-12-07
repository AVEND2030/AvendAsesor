import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { INTERACTIVE_AI_LIMITS } from '../config/ai-gateway';
import type { EmbeddingsGateway } from '../ingestion/embeddings.gateway';
import { EMBEDDINGS_GATEWAY } from '../ingestion/ingestion.tokens';
import { SUPABASE_RETRIEVAL_GATEWAY } from '../supabase/supabase.constants';
import { refersBack } from './anaphora';
import {
  buildContextualRetryQuery,
  contextualRetryMetrics,
  retryIndicatesTopicSwitch,
} from './contextual-retry';
import {
  asksForDates,
  contiguousSchedule,
  coversScheduleTopic,
  type DatedCandidate,
  distinctDatesIn,
  isScheduleEvidence,
  isScheduleTable,
  scheduleQuery,
  scheduleTopicTerms,
  withScheduleEvidence,
} from './dated-evidence';
import { hasTopicTerm } from './domain-lexicon';
import { asksForDocumentStatus } from './document-status';
import { consolidateDocumentEvidence } from './evidence-consolidation';
import {
  reconcileRetrievedDocumentIdentities,
  sanitizeRetrievedEvidence,
} from './evidence-sanitizer';
import {
  hasGeneralSalaryEvidence,
  isBroadSalaryQuestion,
  isSalarySourceCompatible,
  salaryApplicabilityTier,
  salaryQuestionProfile,
  withInheritedSalaryFactors,
} from './salary-applicability';
import { orderSourcesForDelivery } from './temporal-precedence';
import {
  exactDocumentReferencesIn,
  type ExactDocumentReference,
  sourceMatchesExactDocumentReference,
} from './legal-reference';
import {
  RAG_DEFAULT_MATCH_THRESHOLD,
  RAG_MAX_DELIVERED_SOURCES,
  RAG_MAX_SCHEDULE_ADDITIONS,
  RAG_QUERY_TEXT_MAX_CHARS,
  RAG_ROUTING_SCORE_MARGIN,
  RAG_SCHEDULE_CHUNKS_PER_VERSION,
  RAG_SCHEDULE_SEMANTIC_FLOOR,
  RAG_COMPARISON_SCORE_MARGIN,
  RAG_SOURCE_SCORE_MARGIN,
  RAG_TOPIC_SWITCH_SCORE_MARGIN,
} from './rag.constants';
import type {
  RetrievalGateway,
  RetrievedChunk,
  RetrievedModuleAssociation,
  RetrievalScope,
  VersionChunk,
} from './retrieval.gateway';
import { normalizeSpanishText } from './text-normalization';
import { firstScaleRimEvidence } from './rim-evidence';
import { reviewedAdministrativeContext } from './reviewed-administrative-evidence';
import {
  isDirectRemunerationEvidence,
  isRuralAllocationQuestion,
  isRuralPadronQuestion,
  remunerationEvidenceQueries,
} from './remuneration-retrieval';
import {
  administrativeEvidenceQueries,
  isDirectAdministrativeEvidence,
  isForeignContractRegimeSource,
} from './administrative-retrieval';
import {
  evaluationEvidenceQueries,
  isCareerProgressionQuestion,
  isDirectEvaluationEvidence,
  isEvaluationSourceCompatible,
} from './evaluation-retrieval';
import {
  auxiliaryEvidenceQueries,
  isAuxiliaryHiringDocumentsFollowUp,
  isAuxiliarySourceCompatible,
  isDirectAuxiliaryEvidence,
} from './auxiliary-retrieval';
import {
  isCoreLegalEvidence,
  isLegalSource,
  isPrimaryLegalSource,
  legalEvidenceQueries,
  legalTopic,
  legalTopicNeedsPrimaryText,
  namesOtherLaw,
} from './legal-retrieval';
import {
  isDirectReassignmentEvidence,
  isExclusiveExchangeSectionForReassignment,
  isReassignmentCausalEvidence,
  reassignmentEvidenceQueries,
} from './reassignment-retrieval';
import {
  isDirectRationalizationEvidence,
  rationalizationEvidenceQueries,
} from './rationalization-retrieval';
import { directorReplacementEvidenceQueries } from './director-replacement-retrieval';
import {
  isTeacherRequirementsQuestion,
  teacherRequirementsEvidenceQueries,
} from './teacher-requirements-retrieval';
import { removalEvidenceQueries } from './removal-retrieval';
import {
  isDirectTeachingPositionEvidence,
  teachingPositionEvidenceQueries,
} from './teaching-position-retrieval';
import {
  comparisonTopicIntents,
  isTopicIntentEvidence,
  type TopicIntent,
} from './topic-intent';
import {
  isDirectTemporaryPlacementEvidence,
  namesTemporaryPlacementProcess,
  temporaryPlacementQueries,
} from './temporary-placement-retrieval';
import {
  belongsToAdmittedProcedure,
  belongsToAdmittedVersion,
  inheritedTopicIntent,
  isProcessDependentTurn,
  processQueriesForIntent,
  treatsInheritedProcess,
  treatsProcessIntent,
} from './process-context';
import type { MedicalLeaveApplicability } from './medical-leave-applicability';
import {
  coversPage,
  documentTypeMatches,
  pageReferenceIn,
  type PageReference,
} from './page-reference';
import {
  medicalLeaveContextRequests,
  validatedMedicalLeaveEvidence,
} from './medical-leave-evidence';

export interface ResolvedModule {
  id: string;
  name: string;
}

export type RetrievalResult =
  | {
      kind: 'no_evidence';
      /** Referencias nombradas que aún no identifican una norma de forma unívoca. */
      incompleteExactReferences?: ExactDocumentReference[];
      /** Normas nombradas que no tienen evidencia aprobada utilizable. */
      missingExactReferences?: ExactDocumentReference[];
      topRelevanceScore: null;
    }
  | {
      kind: 'ambiguous';
      modules: ResolvedModule[];
      sources: RetrievedChunk[];
      topRelevanceScore: number;
    }
  | {
      kind: 'evidence';
      resolvedModule: ResolvedModule | null;
      sources: RetrievedChunk[];
      topRelevanceScore: number;
    }
  | {
      kind: 'topic_change';
      resolvedModule: ResolvedModule;
      sources: RetrievedChunk[];
      topRelevanceScore: number;
    };

interface SourceRoute {
  kind: 'ambiguous' | 'resolved';
  modules: ResolvedModule[];
  resolvedModule: ResolvedModule | null;
}

function sourceAssociations(
  source: RetrievedChunk,
): RetrievedModuleAssociation[] {
  if (source.moduleAssociations?.length) return source.moduleAssociations;

  return source.moduleIds.map((rootModuleId, index) => ({
    rootModuleId,
    rootModuleName: source.moduleNames[index] ?? 'Módulo sin nombre',
    submoduleId: null,
    submoduleName: null,
  }));
}

/** True when a root or a submodule is genuinely associated with the source. */
function sourceIncludesContext(
  source: RetrievedChunk,
  moduleOrSubmoduleId: string,
): boolean {
  return sourceAssociations(source).some(
    (association) =>
      association.rootModuleId === moduleOrSubmoduleId ||
      association.submoduleId === moduleOrSubmoduleId,
  );
}

/**
 * Evidencia entregable de un proceso resuelto: se conserva lo atribuible al
 * módulo (o sin asociaciones, que no contradice la ruta) y se descarta la cola
 * de otros procesos, para que la lista de referencias de una respuesta no
 * mezcle documentación de procesos no relacionados.
 */
function attributableToModule(
  sources: RetrievedChunk[],
  moduleId: string,
): RetrievedChunk[] {
  return sources.filter((source) => {
    const associations = sourceAssociations(source);
    return associations.length === 0 || sourceIncludesContext(source, moduleId);
  });
}

/**
 * A submodule is disclosed only when every recovered source has one identical
 * submodule association below the detected root. This avoids inventing a
 * narrow route for documents that were associated directly with the root.
 */
export function resolveDetectedSubmodule(
  sources: RetrievedChunk[],
  rootModuleId: string,
): ResolvedModule | null {
  if (!sources.length) return null;

  let common: Map<string, string> | null = null;
  for (const source of sources) {
    const candidates = new Map<string, string>();
    for (const association of sourceAssociations(source)) {
      if (
        association.rootModuleId === rootModuleId &&
        association.submoduleId !== null &&
        association.submoduleName !== null
      ) {
        candidates.set(association.submoduleId, association.submoduleName);
      }
    }
    if (!candidates.size) return null;
    if (common === null) {
      common = candidates;
    } else {
      const intersection = new Map<string, string>();
      common.forEach((name, id) => {
        if (candidates.has(id)) intersection.set(id, name);
      });
      common = intersection;
    }
    if (!common.size) return null;
  }

  if (common?.size !== 1) return null;
  const entry = common ? Array.from(common.entries())[0] : undefined;
  if (!entry) return null;
  const [id, name] = entry;
  return { id, name };
}

function resolveSelectedRootModule(
  sources: RetrievedChunk[],
  selectedModuleId: string,
): ResolvedModule | null {
  const roots = new Map<string, string>();
  for (const source of sources) {
    for (const association of sourceAssociations(source)) {
      if (
        association.rootModuleId === selectedModuleId ||
        association.submoduleId === selectedModuleId
      ) {
        roots.set(association.rootModuleId, association.rootModuleName);
      }
    }
  }
  if (roots.size !== 1) return null;
  const [id, name] = roots.entries().next().value as [string, string];
  return { id, name };
}

function clampScore(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function topScore(sources: RetrievedChunk[]): number {
  return clampScore(Math.max(...sources.map((source) => source.semanticScore)));
}

function evidenceTokens(content: string): string[] {
  return normalizeSpanishText(content)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/u)
    .filter(Boolean);
}

const LEXICAL_STOP_WORDS = new Set([
  'aunque',
  'cual',
  'cuales',
  'cuando',
  'cuanta',
  'cuantas',
  'cuanto',
  'cuantos',
  'debe',
  'deben',
  'debo',
  'desde',
  'donde',
  'esta',
  'estas',
  'este',
  'estos',
  'hace',
  'hacer',
  'hasta',
  'los',
  'mas',
  'menos',
  'muy',
  'necesita',
  'necesito',
  'para',
  'pero',
  'porque',
  'presentar',
  'presento',
  'puede',
  'pueden',
  'que',
  'solicitar',
  'solicito',
  'solo',
  'sobre',
  'tambien',
  'tiene',
  'tienen',
  'todo',
  'toda',
  'todos',
  'todas',
  'una',
  'uno',
  'unos',
  'unas',
]);

function lexicalQueryTerms(text: string): string[] {
  return [
    ...new Set(
      (normalizeSpanishText(text).match(/[\p{L}\p{N}]{4,}/gu) ?? []).filter(
        (term) => !LEXICAL_STOP_WORDS.has(term),
      ),
    ),
  ];
}

/**
 * El rescate léxico no se conforma con una palabra común: exige que el
 * fragmento cubra al menos dos términos de la consulta (o uno cuando la
 * consulta solo tiene uno o dos). Sin esta comprobación, una coincidencia
 * débil podía reabrir la banda de «sin evidencia» que el umbral semántico
 * acababa de cerrar.
 */
function lexicalCoverage(question: string, content: string): boolean {
  const terms = lexicalQueryTerms(question);
  if (!terms.length) return false;
  // Un término corto y genérico («plazo») no basta para reabrir el fail-closed.
  if (terms.length === 1 && terms[0].length < 7) return false;
  const words = normalizeSpanishText(content).match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  const matched = terms.filter((term) => {
    const prefix = term.slice(0, Math.max(4, term.length - 2));
    return words.some(
      (word) => word.startsWith(prefix) || prefix.startsWith(word),
    );
  });
  return matched.length >= (terms.length <= 1 ? 1 : 2);
}

/**
 * Quita fragmentos vecinos repetidos de una misma versión. Esta colección se
 * usa para decidir la ruta: no se puede colapsar aún evidencia de documentos
 * distintos porque podría ocultar un segundo módulo aplicable.
 */
function sourcesWithoutVersionDuplicates(
  sources: RetrievedChunk[],
): RetrievedChunk[] {
  const kept: Array<{
    source: RetrievedChunk;
    text: string;
  }> = [];
  for (const source of sources) {
    const text = evidenceTokens(source.chunkContent).join(' ');
    const sourceHasArticle = /\barticulo\s+\d+\b/iu.test(
      normalizeSpanishText(source.chunkContent),
    );
    const repeated = kept.some((item) => {
      const keptHasArticle = /\barticulo\s+\d+\b/iu.test(
        normalizeSpanishText(item.source.chunkContent),
      );
      return (
        item.source.documentVersionId === source.documentVersionId &&
        // Un artículo puede definir el alcance de una cifra situada en el
        // siguiente fragmento. No se colapsa frente a una portada, aunque
        // compartan gran parte del vocabulario del documento.
        !(sourceHasArticle && !keptHasArticle) &&
        (item.text === text || item.text.includes(text))
      );
    });
    if (!repeated) kept.push({ source, text });
  }
  return kept.map((item) => item.source);
}

/**
 * Quita evidencia idéntica para una respuesta visible. Entre documentos solo
 * colapsa texto normalizado idéntico: una diferencia breve puede contener una
 * excepción, negación, importe o condición jurídica material y por eso se
 * conserva. La decisión de módulo siempre se toma antes, con
 * `sourcesWithoutVersionDuplicates`.
 */
function uniqueSources(sources: RetrievedChunk[]): RetrievedChunk[] {
  const kept: Array<{
    source: RetrievedChunk;
    text: string;
  }> = [];
  for (const source of sourcesWithoutVersionDuplicates(sources)) {
    const text = evidenceTokens(source.chunkContent).join(' ');
    const repeated = kept.some((item) => item.text === text);
    if (!repeated) kept.push({ source, text });
  }
  return kept.map((item) => item.source);
}

/**
 * La situación documental y los factores explícitos de una consulta salarial
 * se aplican antes de comparar puntajes. Una similitud alta no vuelve vigente a
 * una fuente reemplazada ni hace aplicable una cifra de otra jornada, cargo,
 * condición, escala o período.
 */
function sourcesEligibleForQuestion(
  sources: RetrievedChunk[],
  question: string,
  retrievalScope: RetrievalScope,
): RetrievedChunk[] {
  return sources.filter((source) => {
    if (
      retrievalScope === 'current' &&
      source.documentSituation !== 'current'
    ) {
      return false;
    }
    return (
      isSalarySourceCompatible(question, source) &&
      isEvaluationSourceCompatible(question, source) &&
      isAuxiliarySourceCompatible(question, source) &&
      // La norma del otro régimen no respalda una pregunta sobre el término del
      // contrato, aunque use la misma denominación.
      !isForeignContractRegimeSource(question, source)
    );
  });
}

const REPEAL_REFERENCE_WINDOW =
  /\bderog(?:a|an|ar|aci[oó]n|atoria)[\s\S]{0,360}/giu;

/**
 * Una norma recuperada puede declarar que otra deja de regir para el mismo
 * concepto salarial. Se descarta únicamente la fuente que la propia evidencia
 * identifica dentro de una cláusula de derogación; no se infiere vigencia por
 * fecha ni se modifica el catálogo documental.
 */
function withoutExplicitlyRepealedSalarySources(
  sources: RetrievedChunk[],
  question: string,
): RetrievedChunk[] {
  if (!salaryQuestionProfile(question).isSalaryQuestion) return sources;
  const repealed = new Set<string>();
  for (const source of sources) {
    for (const clause of source.chunkContent.matchAll(
      REPEAL_REFERENCE_WINDOW,
    )) {
      for (const reference of exactDocumentReferencesIn(clause[0])) {
        if (reference.complete) repealed.add(reference.lookupKey);
      }
    }
  }
  if (!repealed.size) return sources;
  return sources.filter((source) => {
    const ownReferences = exactDocumentReferencesIn(source.documentTitle);
    return !ownReferences.some((reference) =>
      repealed.has(reference.lookupKey),
    );
  });
}

/** Fuentes a no más de `margin` del mejor puntaje, en su orden original. */
function withinScoreMargin(
  sources: RetrievedChunk[],
  margin: number,
): RetrievedChunk[] {
  if (!sources.length) return sources;
  const best = Math.max(...sources.map((source) => source.semanticScore));
  return sources.filter((source) => source.semanticScore >= best - margin);
}

/**
 * C18: una comparación de escalas («muéstrame en una tabla los incrementos…
 * que figuran en los documentos, ordenados del más reciente al más antiguo»)
 * pierde el ancla salarial al combinar instrucciones de formato y orden. Estas
 * frases no añaden sustento: se retiran solo de la consulta de búsqueda, y la
 * pregunta original sigue guiando el prompt y las compuertas.
 */
export function searchableSalaryQuestion(question: string): string {
  if (!isBroadSalaryQuestion(question)) return question;
  return question
    .replace(/,?\s*que figuran en los documentos/giu, ' ')
    .replace(/,?\s*ordenad[oa]s? del m[áa]s reciente al m[áa]s antiguo/giu, ' ')
    .replace(/\s{2,}/gu, ' ')
    .trim();
}

/** Una comparación explícita de incrementos debe usar la escala canónica. */
export function prefersCanonicalSalarySources(question: string): boolean {
  return /\b(?:incrementos?|comparaci[oó]n|comparar|m[áa]s reciente|m[áa]s antiguo)\b/iu.test(
    question,
  );
}

/**
 * Consolida la evidencia por documento y la ordena con precedencia temporal
 * determinista. Un documento no debe ocupar varias referencias por fragmentos
 * contiguos y la situación documental pesa más que el año.
 */
function prepareDelivery(
  sources: RetrievedChunk[],
  question?: string,
): RetrievedChunk[] {
  return orderSourcesForDelivery(
    consolidateDocumentEvidence(sources),
    question
      ? {
          applicability: (source: RetrievedChunk) =>
            salaryApplicabilityTier(question, source),
        }
      : {},
  );
}

function withSalaryRuleContext(
  delivered: RetrievedChunk[],
  candidates: RetrievedChunk[],
  question: string | undefined,
): RetrievedChunk[] {
  if (!question) return delivered;
  const profile = salaryQuestionProfile(question);
  if (profile.condition !== 'nombrado' || profile.scale !== '1') {
    return delivered;
  }
  const articles = candidates.filter((source) =>
    /\bremuneracion\s+integra\s+mensual(?:\s*\(?rim\)?)?.{0,120}\bprimera\s+escala\s+magisterial\b/u.test(
      normalizeSpanishText(source.chunkContent),
    ),
  );
  if (!articles.length) return delivered;
  const newestYear = Math.max(
    ...articles.map((source) => source.issuanceYear ?? 0),
  );
  const article = articles
    .filter((source) => (source.issuanceYear ?? 0) === newestYear)
    .sort((left, right) => {
      const leftHasArticle = /\barticulo\s+1\b/iu.test(
        normalizeSpanishText(left.chunkContent),
      );
      const rightHasArticle = /\barticulo\s+1\b/iu.test(
        normalizeSpanishText(right.chunkContent),
      );
      return Number(rightHasArticle) - Number(leftHasArticle);
    })[0];
  if (
    !article ||
    delivered.some((source) => source.chunkId === article.chunkId)
  ) {
    return delivered;
  }
  // El artículo define a qué cifra corresponde el fragmento contiguo. Va
  // delante para que las citas de una operación aritmética mantengan primero
  // la regla y luego el importe, sin reemplazar otras fuentes entregables.
  return [article, ...delivered];
}

/**
 * Un fragmento desarrolla la figura en su cuerpo y no solo en el título del
 * documento. Los cronogramas y anexos llevan el nombre del proceso en el título
 * sin desarrollarlo, y `isTopicIntentEvidence` los acepta por ese título; cuando
 * existe un fragmento que sí lo trata, la plaza reservada es para él.
 */
function namesFigureInBody(
  intent: TopicIntent,
  source: RetrievedChunk,
): boolean {
  if (intent.id === 'temporary-placement')
    return namesTemporaryPlacementProcess(source);
  if (intent.id === 'reassignment')
    return /\breasignacion(?:es)?\b/u.test(
      normalizeSpanishText(source.chunkContent),
    );
  return true;
}

/**
 * Evidencia que se entrega al modelo y al usuario: dentro de la banda de
 * relevancia, consolidada por documento (una referencia visible por versión,
 * salvo que otra ubicación aporte algo materialmente distinto) y en orden
 * determinista con precedencia temporal. `question` aporta la aplicabilidad al
 * concepto consultado: en una consulta salarial, la remuneración general
 * vigente precede a una asignación especial.
 */
function relevantSources(
  sources: RetrievedChunk[],
  limit: number,
  question?: string,
  scoreMargin = RAG_SOURCE_SCORE_MARGIN,
): RetrievedChunk[] {
  const ranked = uniqueSources(byScoreDescending(sources));
  const direct = question
    ? ranked.filter(
        (source) =>
          isDirectRemunerationEvidence(question, source) ||
          isDirectAdministrativeEvidence(question, source) ||
          isDirectEvaluationEvidence(question, source) ||
          isDirectAuxiliaryEvidence(question, source),
      )
    : [];
  const comparisonIntents = question ? comparisonTopicIntents(question) : [];
  const comparisonPool = comparisonIntents.length
    ? uniqueSources([
        ...withinScoreMargin(ranked, RAG_COMPARISON_SCORE_MARGIN),
        // Una figura nombrada en la pregunta no puede quedar fuera del pozo por
        // puntuación: la banda protege contra coincidencias de vocabulario, no
        // contra la norma que el propio turno nombra. En CD-07 la norma de
        // destaque puntúa 0.529 frente a 0.783 de la de reasignación y quedaba
        // fuera por 0.054, así que la reserva nunca encontraba su figura.
        ...ranked.filter((source) =>
          comparisonIntents.some((intent) =>
            isTopicIntentEvidence(intent, question ?? '', source),
          ),
        ),
      ])
    : [];
  const eligible = prepareDelivery(
    uniqueSources([
      ...withinScoreMargin(ranked, scoreMargin),
      // La fuente sigue siendo resultado de la misma consulta y del mismo
      // umbral; solo se evita que una coincidencia salarial genérica la saque
      // de la respuesta cuando el propio texto sí trata el concepto pedido.
      ...direct,
    ]),
    question,
  );
  const distinctDocuments = new Set(
    eligible.map((source) => source.documentVersionId),
  ).size;
  // Reserva la mayoría de plazas iniciales para versiones distintas. Después
  // vuelve al orden por relevancia y completa con chunks vecinos del mismo
  // documento, necesarios para condiciones y excepciones.
  const diversityTarget = Math.min(
    distinctDocuments,
    Math.max(1, Math.ceil(limit * 0.6)),
  );
  const selected: RetrievedChunk[] = [];
  const selectedChunks = new Set<string>();
  const selectedDocuments = new Set<string>();

  // La evidencia directa se reserva antes de completar el cupo con documentos
  // de incremento general. No aumenta el conjunto recuperado: solo protege la
  // fuente que efectivamente trata el padron, ascenso o revisión de planilla
  // consultado frente al orden cronológico del resto.
  for (const source of eligible) {
    if (
      !question ||
      (!isDirectRemunerationEvidence(question, source) &&
        !isDirectAdministrativeEvidence(question, source) &&
        !isDirectEvaluationEvidence(question, source) &&
        !isDirectAuxiliaryEvidence(question, source))
    )
      continue;
    if (selectedChunks.has(source.chunkId)) continue;
    selected.push(source);
    selectedChunks.add(source.chunkId);
    selectedDocuments.add(source.documentVersionId);
    if (selected.length === limit) {
      return withSalaryRuleContext(selected, sources, question);
    }
  }

  // En comparaciones explícitas, cada intención necesita una fuente propia.
  // El pozo es la banda acotada de comparación, nunca `direct`, y se comparte
  // el registro de selección para no duplicar versión ni fragmento.
  for (const intent of comparisonIntents) {
    if (selected.length === limit) break;
    const candidates = comparisonPool.filter(
      (source) =>
        !selectedChunks.has(source.chunkId) &&
        !selectedDocuments.has(source.documentVersionId) &&
        isTopicIntentEvidence(intent, question ?? '', source),
    );
    // El título de una norma basta para acreditar la figura, pero un anexo o un
    // cronograma lo llevan en el título sin desarrollar el trámite. Cuando
    // existe un fragmento que sí nombra el proceso en su cuerpo, la plaza
    // reservada es para él.
    const candidate =
      candidates.find((source) => namesFigureInBody(intent, source)) ??
      candidates[0];
    if (!candidate) continue;
    selected.push(candidate);
    selectedChunks.add(candidate.chunkId);
    selectedDocuments.add(candidate.documentVersionId);
  }

  for (const source of eligible) {
    if (selectedDocuments.has(source.documentVersionId)) continue;
    selected.push(source);
    selectedChunks.add(source.chunkId);
    selectedDocuments.add(source.documentVersionId);
    if (selectedDocuments.size === diversityTarget) break;
  }
  for (const source of eligible) {
    if (selected.length === limit) break;
    if (selectedChunks.has(source.chunkId)) continue;
    selected.push(source);
  }
  return withSalaryRuleContext(selected, sources, question);
}

function byScoreDescending(sources: RetrievedChunk[]): RetrievedChunk[] {
  return [...sources].sort(
    (left, right) =>
      right.semanticScore - left.semanticScore ||
      right.lexicalScore - left.lexicalScore,
  );
}

function balancedUniqueSources(
  limit: number,
  ...groups: RetrievedChunk[][]
): RetrievedChunk[] {
  const result: RetrievedChunk[] = [];
  const seen = new Set<string>();
  const longestGroup = Math.max(0, ...groups.map((group) => group.length));

  for (
    let index = 0;
    index < longestGroup && result.length < limit;
    index += 1
  ) {
    for (const group of groups) {
      const source = group[index];
      if (!source || seen.has(source.chunkId)) continue;
      seen.add(source.chunkId);
      result.push(source);
      if (result.length === limit) break;
    }
  }

  return result;
}

/**
 * Palabras de los nombres de módulo que no discriminan entre procesos: son
 * genéricas del dominio (docente, educación), funcionales (para, como) o
 * describen un aspecto administrativo común (situaciones). Su presencia en la
 * consulta no debe desempatar un conflicto entre módulos.
 */
const MODULE_NAME_STOPWORDS = new Set([
  'como',
  'desde',
  'docencia',
  'docente',
  'docentes',
  'educacion',
  'entre',
  'general',
  'hacia',
  'magisterial',
  'otros',
  'para',
  'situaciones',
  'sobre',
]);

function significantModuleTokens(name: string): string[] {
  return normalizeSpanishText(name)
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length >= 4 && !MODULE_NAME_STOPWORDS.has(token));
}

/**
 * Variantes coloquiales verificadas contra consultas reales: la gente escribe
 * «contrato docente» donde el módulo dice «contratación». Solo se registran
 * pares probados; no se inventan sinónimos.
 */
const QUESTION_WORD_ALIASES: Record<string, string> = {
  contrato: 'contratacion',
  contratos: 'contratacion',
};

/** Coincidencia por palabra completa o flexión (plural/sufijo cercano). */
function questionWordMatchesToken(word: string, token: string): boolean {
  const candidate = QUESTION_WORD_ALIASES[word] ?? word;
  if (candidate.length < 4) return false;
  if (candidate.startsWith(token)) return true;
  // «remuneracion» → «remuneraciones» sí; «administra» → «administrativas»
  // no (proporción demasiado corta, sería un falso positivo genérico).
  return token.startsWith(candidate) && candidate.length / token.length >= 0.8;
}

function questionMentionsModuleToken(
  normalizedQuestion: string,
  token: string,
): boolean {
  return normalizedQuestion
    .split(/[^a-z0-9]+/u)
    .some((word) => questionWordMatchesToken(word, token));
}

/**
 * Cuando dos módulos compiten por puntajes casi idénticos, el nombre del
 * módulo mencionado en la propia consulta («contratación docente» frente a
 * «auxiliares») desempata: pedir precisión a quien ya nombró su tema es un
 * falso positivo. Solo resuelve con una ventaja estricta sobre el segundo
 * candidato; un empate mantiene la aclaración.
 */
export function disambiguateRouteByQuestion(
  question: string,
  modules: ResolvedModule[],
  sources: RetrievedChunk[] = [],
): ResolvedModule | null {
  if (modules.length < 2) return null;
  const normalizedQuestion = normalizeSpanishText(question);
  const comparison = /\b(?:compara\w*|diferencia\w*|versus|vs)\b/u.test(
    normalizedQuestion,
  );
  const score = (includeSubmodules: boolean) =>
    modules
      .map((module) => {
        const matchedTokens = [
          ...new Set(
            [
              module.name,
              ...(includeSubmodules ? sources : []).flatMap((source) =>
                sourceAssociations(source)
                  .filter(
                    (association) => association.rootModuleId === module.id,
                  )
                  .map((association) => association.submoduleName ?? ''),
              ),
            ].flatMap(significantModuleTokens),
          ),
        ].filter((token) =>
          questionMentionsModuleToken(normalizedQuestion, token),
        );
        return { module, matchedTokens, hits: matchedTokens.length };
      })
      .filter((entry) => entry.hits > 0)
      .sort((left, right) => right.hits - left.hits);
  // Los nombres de raíz conservan su precedencia. Una palabra genérica de un
  // submódulo vecino no borra un proceso ya explícito («contrato docente»).
  if (comparison) {
    const candidates = score(true);
    const distinctive = candidates.filter((candidate) =>
      candidate.matchedTokens.some(
        (token) =>
          !candidates.some(
            (other) =>
              other.module.id !== candidate.module.id &&
              other.matchedTokens.includes(token),
          ),
      ),
    );
    if (distinctive.length > 1) return null;
  }
  for (const includeSubmodules of [false, true]) {
    const scored = score(includeSubmodules);
    if (comparison && scored.length > 1) return null;
    const [best, second] = scored;
    if (best && best.hits > (second?.hits ?? 0)) return best.module;
  }
  return null;
}

/**
 * Decide el módulo de la evidencia. Solo cuentan las fuentes dominantes (a
 * `RAG_ROUTING_SCORE_MARGIN` del mejor puntaje): una fuente de cola de otro
 * módulo no es una segunda interpretación real. Si todas comparten al menos un
 * módulo, la ruta está resuelta —también cuando un mismo documento está
 * asociado a varios módulos—; solo hay ambigüedad cuando las fuentes dominantes
 * apuntan a módulos distintos sin ninguno en común.
 */
function routeSources(allSources: RetrievedChunk[]): SourceRoute {
  const sources = withinScoreMargin(allSources, RAG_ROUTING_SCORE_MARGIN);
  const modules = new Map<string, string>();
  let commonModuleIds: Set<string> | null = null;

  for (const source of sources) {
    const sourceModuleIds = new Set(source.moduleIds);
    commonModuleIds = commonModuleIds
      ? new Set([...commonModuleIds].filter((id) => sourceModuleIds.has(id)))
      : sourceModuleIds;

    source.moduleIds.forEach((id, index) => {
      modules.set(id, source.moduleNames[index] ?? 'Módulo sin nombre');
    });
  }

  const sortedModules = [...modules]
    .map(([id, name]) => ({ id, name }))
    .sort((left, right) =>
      left.name.localeCompare(right.name, 'es', { sensitivity: 'base' }),
    );
  const common = new Set(commonModuleIds ?? []);

  if (common.size >= 1) {
    // Módulo común preferido: el primero de la fuente mejor puntuada.
    const id =
      sources[0]?.moduleIds.find((moduleId) => common.has(moduleId)) ??
      [...common][0];
    if (!id) throw new Error('RAG_INVALID_MODULE_ROUTE');
    return {
      kind: 'resolved',
      modules: sortedModules,
      resolvedModule: {
        id,
        name: modules.get(id) ?? 'Módulo sin nombre',
      },
    };
  }

  if (sortedModules.length === 1) {
    return {
      kind: 'resolved',
      modules: sortedModules,
      resolvedModule: sortedModules[0] ?? null,
    };
  }

  return {
    kind: 'ambiguous',
    modules: sortedModules,
    resolvedModule: null,
  };
}

function cleanContextValue(value: string): string {
  return [...value]
    .map((character) => {
      const codePoint = character.codePointAt(0);
      return codePoint !== undefined && (codePoint <= 31 || codePoint === 127)
        ? ' '
        : character;
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

function contextualQuery(
  question: string,
  priorUserQuestions: string[],
): string {
  if (!priorUserQuestions.length) return question;
  // Presupuesto dentro del límite de texto de la RPC (8.000); si no alcanza se
  // conservan las consultas más recientes (el final del contexto).
  const budget = RAG_QUERY_TEXT_MAX_CHARS - question.length - 64;
  if (budget <= 0) return question;
  const context = priorUserQuestions
    .slice(-4)
    .map(cleanContextValue)
    .filter(Boolean)
    .join(' | ')
    .slice(-budget)
    .trim();

  return context
    ? `Consultas anteriores: ${context}\nPregunta actual: ${question}`
    : question;
}

/**
 * Un seguimiento elíptico ("¿y cuál es el plazo?", "¿y para auxiliares?") o
 * que remite a lo anterior ("¿y me pagan durante ese tiempo?") solo se entiende
 * con las consultas previas. Uno que nombra su propio tema sin remitir a lo
 * anterior ("¿y para una permuta?") se busca por sí mismo en la búsqueda global.
 */
/**
 * «¿Y un docente?», «¿y un director?» o «¿y un auxiliar?» introducen un ROL
 * nuevo aunque no nombren un trámite: son una pregunta nueva, no una elipsis
 * del turno anterior. «¿Y el plazo?» o «¿y para auxiliares?» sí son elipsis.
 */
const NEW_ROLE_FOLLOW_UP =
  /^[¿?]?\s*(?:(?:y|e|o|pero|entonces|ademas|tambien)\s+)?(?:(?:un|una|los|las|el|la)\s+)?(?:docentes?|profesor(?:a|es|as)?|profes?|maestr[oa]s?|director(?:a|es|as)?|auxiliar(?:es)?(?: de educacion)?|subdirector(?:a|es|as)?)(?:\s+de\s+aula)?\s*[.?!¿?]*$/u;

export function isEllipticalFollowUp(question: string): boolean {
  const normalized = normalizeSpanishText(question);
  // «Qué se requiere para ser docente?» no nombra un trámite del léxico, pero
  // sí es una pregunta nueva con tema propio: no debe heredar el sueldo del
  // turno anterior.
  if (isTeacherRequirementsQuestion(question)) return false;
  // Un seguimiento que cambia de rol es una pregunta nueva.
  if (NEW_ROLE_FOLLOW_UP.test(normalized)) return false;
  return !hasTopicTerm(normalized) || refersBack(question);
}

/**
 * Prefijos de contexto sintético que no son declaraciones de la persona: el
 * extracto de una respuesta anterior o la propuesta que el asistente formuló y
 * la persona aceptó. No deben heredar factores salariales.
 */
const SYNTHETIC_CONTEXT_PREFIX = /^(?:Respuesta anterior|Propuesta aceptada):/u;

/**
 * Consultas previas cuyos factores declarados completan la actual: solo la
 * respuesta a una aclaración (o un seguimiento elíptico) hereda; una consulta
 * con tema propio es una pregunta nueva. El extracto de una respuesta anterior
 * del asistente no es una declaración de la persona.
 */
export function inheritedFactorQuestions(
  question: string,
  priorUserQuestions: readonly string[],
  forceContext: boolean,
): string[] {
  if (!priorUserQuestions.length) return [];
  const profile = salaryQuestionProfile(question);
  const normalized = normalizeSpanishText(question);
  // Una pregunta de ascenso o progresión de carrera tiene su propio tema y no
  // hereda jornada, vínculo ni escala de una consulta salarial anterior: el
  // dato de la escala aquí identifica el proceso, no una cifra. Si la pregunta
  // pide una cifra, sí conserva los factores que la persona ya declaró.
  if (isCareerProgressionQuestion(question) && !profile.isSalaryQuestion) {
    return [];
  }
  // Los requisitos generales para ser docente son un tema nuevo: no heredan
  // jornada, vínculo ni escala de una consulta salarial anterior.
  if (isTeacherRequirementsQuestion(question)) return [];
  if (!profile.isSalaryQuestion && SELF_CONTAINED_NON_SALARY.test(normalized)) {
    return [];
  }
  // Forzar contexto por una aclaración no debe convertir una nueva pregunta
  // salarial con cargo propio en una continuación de la anterior.
  const resumedQuestion =
    /^(?:¿\s*)?(?:volviendo|regresando|retomando|volvamos|regresemos)\s+(?:al?\s+)?(?:(?:el|la)\s+)?(?:sueldo|salario|remuneracion)\b[,\s:]*(.+)$/u.exec(
      normalized,
    )?.[1];
  const resumesSalary =
    profile.isSalaryQuestion &&
    profile.role === null &&
    Boolean(
      resumedQuestion &&
      continuesSalaryThread(
        resumedQuestion.replace(
          /\b(?:un[oa]?|el|la)\s+(?:nombrad[oa]|contratad[oa])\b/u,
          ' ',
        ),
      ),
    );
  if (!resumesSalary && asksAboutANewSubject(question)) {
    return [];
  }
  if (
    !resumesSalary &&
    (!forceContext || profile.isSalaryQuestion) &&
    !continuesSalaryThread(question)
  )
    return [];
  const turns = priorUserQuestions.filter(
    (prior) => !SYNTHETIC_CONTEXT_PREFIX.test(prior),
  );
  // Se hereda desde la consulta salarial más reciente hasta ahora. Si entre
  // ella y este turno hubo una consulta con tema propio que no es salarial, la
  // conversación cambió de tema y esos factores ya no describen a la persona.
  const inherited: string[] = [];
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    if (
      resumesSalary &&
      inherited.length === 0 &&
      !continuesSalaryThread(turns[index]) &&
      !salaryQuestionProfile(turns[index]).isSalaryQuestion
    )
      continue;
    inherited.unshift(turns[index]);
    const turnProfile = salaryQuestionProfile(turns[index]);
    if (turnProfile.isSalaryQuestion) {
      // Una pregunta salarial elíptica también puede necesitar el cargo y el
      // sector del inicio del hilo: «¿y cuánto gana por 30 horas?» no es una
      // consulta completa por sí sola.
      const ellipticalSalary =
        turnProfile.role === null && continuesSalaryThread(turns[index]);
      if (!ellipticalSalary) return inherited;
      continue;
    }
    if (!continuesSalaryThread(turns[index])) return [];
  }
  return [];
}

/** En una consulta salarial, estos términos de tema son factores de la cifra. */
const SALARY_FACTOR_TERMS =
  /\b(?:jornadas?|carga horaria|escala magisterial|escala remunerativa)\b/gu;

/**
 * Un turno sigue el hilo de una consulta salarial cuando es elíptico o cuando
 * solo nombra un factor de la cifra («Jornada de 30 horas», «Escala 2»): la
 * aclaración que se le hizo a la persona usa esas mismas palabras. Un turno con
 * otro tema propio («licencia por enfermedad») lo interrumpe.
 */
/**
 * Pedidos de documentos, requisitos, plazos o pasos que no son salariales. Son
 * un cambio de aspecto dentro del tema, no una continuación de la cifra: no
 * deben heredar jornada, vínculo, escala ni año de una consulta salarial.
 */
const SELF_CONTAINED_NON_SALARY =
  /\b(?:documentos?|archivos?|anexos?|expediente|requisitos?|plazos?|pasos?|procedimiento)\b/u;

/**
 * Formas de pregunta que abren un tema propio aunque sus palabras no estén en
 * el léxico del RAG (SIAGIE, CNEB, uso del celular personal, etc.). Se usan como
 * señal estructural, no como inventario de temas: un seguimiento elíptico de la
 * cifra («¿y el año pasado?», «¿cómo se calcula?») no encaja aquí porque no
 * nombra un objeto ni una acción nueva. Se excluyen «tengo» y «estoy» porque
 * son también la forma natural de responder a la aclaración salarial («Tengo
 * 30 horas», «Estoy nombrado»): esos turnos no son preguntas sobre un tema
 * nuevo y siguen resolviéndose por el léxico de temas.
 */
const NEW_SUBJECT_QUESTION_FORM =
  /\b(?:que sabes (?:del|de|sobre)|como (?:funciona|se usa|hago|hace)|donde (?:puedo|esta|se)|me pueden|debo)\b/u;

/**
 * Factores que en una consulta salarial son datos de la cifra y no un tema:
 * «soy nombrado» responde a la aclaración salarial; «me expulsaron» no.
 */
const SALARY_FACTOR_WORDS =
  /\b(?:cuanto\s+(?:gana|ganan|gano|ganaria)|nombrad[oa]s?|contratad[oa]s?|jornadas?|carga horaria|escala magisterial|escala remunerativa)\b/gu;

/**
 * El turno nombra otro tema, no un factor de la cifra. Es el corte que también
 * se aplica al responder una aclaración: «soy nombrado» sigue el hilo salarial,
 * «me expulsaron ayer» no.
 *
 * El criterio combina el léxico de temas con formas de pregunta que abren un
 * asunto ajeno al corpus. Los seguimientos elípticos («¿cómo se calcula?»,
 * «¿cuál es el monto máximo?», «¿desde cuándo rige para los docentes?») no
 * encajan en esas formas, aunque empiecen con un interrogativo y nombren roles.
 * Las declaraciones de factor («Tengo 30 horas», «Estoy nombrado») tampoco
 * encajan y siguen el hilo salarial por el léxico de temas.
 */
function asksAboutANewSubject(turn: string): boolean {
  if (salaryQuestionProfile(turn).isSalaryQuestion) return false;
  const normalized = normalizeSpanishText(turn);
  if (SELF_CONTAINED_NON_SALARY.test(normalized)) return true;
  if (NEW_SUBJECT_QUESTION_FORM.test(normalized)) return true;
  return hasTopicTerm(normalized.replace(SALARY_FACTOR_WORDS, ' '));
}

function continuesSalaryThread(turn: string): boolean {
  // Solo es un factor de la cifra cuando trae su valor («jornada de 30 horas»,
  // «escala magisterial 2»); «¿cuál es la jornada laboral de un auxiliar?» es
  // otra pregunta.
  const profile = salaryQuestionProfile(turn);
  const declaresFactor =
    profile.jornadaHours !== null || profile.scale !== null;
  const normalized = normalizeSpanishText(turn);
  // An elliptical switch of employment regime names a salary factor, not a
  // recruitment process. Require the whole phrase to be a factor reference.
  if (
    profile.condition !== null &&
    /^(?:¿\s*)?(?:y|o|pero|tambien)\s+(?:(?:un[oa]?|el|la)\s+)?(?:nombrad[oa]|contratad[oa])(?:\s+(?:de\s+(?:la\s+)?)?(?:(?:primera|segunda|tercera|cuarta|quinta|sexta|septima|octava)\s+escala(?:\s+magisterial)?|escala(?:\s+magisterial)?\s+[1-8]))?\s*\??$/u.test(
      normalized,
    )
  )
    return true;
  if (
    profile.isSalaryQuestion &&
    profile.role === null &&
    !profile.asksSpecialAllocation
  ) {
    const remainingTopic = normalized.replace(
      /\b(?:remuneracion(?:es)?|sueldos?|salarios?|cuanto\s+(?:gana|ganan|gano|ganaria)|sector\s+(?:public[oa]|privad[oa])|public[oa]|privad[oa]|jornadas?|carga horaria|escala magisterial|escala remunerativa)\b/gu,
      ' ',
    );
    // Solo formularios sin sujeto/cargo identificable heredan la consulta.
    // Cualquier palabra no reconocida se trata como tema propio, incluso sin
    // artículo («cuánto gana ingeniero»).
    const residue = remainingTopic
      .replace(
        /\b(?:y|e|o|pero|entonces|ademas|tambien|cuanto|cual|seria|gana|ganan|gano|ganaria|percibe|perciben|cobra|cobran|se|es|de|del|la|el|los|las|un|una|en|por|para|con|al|ano|anos|horas?|laboral|peru|mes|mensual(?:es)?|regimen)\b|\d+|[^a-z]+/gu,
        ' ',
      )
      .trim();
    return !hasTopicTerm(remainingTopic) && !residue;
  }
  if (!profile.isSalaryQuestion && SELF_CONTAINED_NON_SALARY.test(normalized)) {
    return false;
  }
  return (
    !hasTopicTerm(
      declaresFactor
        ? normalized.replace(SALARY_FACTOR_TERMS, ' ')
        : normalized,
    ) || refersBack(turn)
  );
}

const ARCHIVED_INTENT_PATTERNS = [
  /\barchivad[oa]s?\b/u,
  /\bantecedentes? historicos? especificos?\b/u,
  /\bconservad[oa]s? (?:unicamente |solo )?como antecedentes? historicos?\b/u,
];

const HISTORICAL_INTENT_PATTERNS = [
  /\bantecedentes?\b/u,
  /\bhistoric[oa]s?\b/u,
  /\bcompar(?:ar|acion|aciones|ativa|ativas|ativo|ativos)\b/u,
  /\bevolucion\b/u,
  /\b(?:diferencias?|cambios?) entre versiones?\b/u,
  /\bversion(?:es)? (?:anterior|anteriores|previa|previas)\b/u,
  /\b(?:norma|normativa|documento|regla)s? (?:anterior|anteriores|previa|previas)\b/u,
  /\b(?:reemplazad[oa]s?|derogad[oa]s?|sin vigencia)\b/u,
  /\b(?:antes|anteriormente)\b/u,
];

/**
 * Keeps historical material fail-closed unless the current question asks for
 * it explicitly. Archived material requires an even stronger explicit signal.
 */
export function detectRetrievalScope(
  question: string,
  currentYear = new Date().getUTCFullYear(),
): RetrievalScope {
  const normalized = normalizeSpanishText(question);

  if (ARCHIVED_INTENT_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return 'archived_explicit';
  }

  if (
    HISTORICAL_INTENT_PATTERNS.some((pattern) => pattern.test(normalized)) ||
    asksForDocumentStatus(question)
  ) {
    return 'historical';
  }

  const years = normalized.match(/\b(?:19|20)\d{2}\b/gu) ?? [];
  if (years.some((year) => Number(year) < currentYear)) {
    return 'historical';
  }

  return 'current';
}

/**
 * Otro fragmento de una versión ya entregada: hereda los datos del documento
 * (título, tipo, situación, módulos) y conserva su propia ubicación. Su
 * relevancia es la del documento que lo ancla: entra porque su archivo ya
 * sustenta la respuesta, no por parecerse a la pregunta.
 */
function chunkFromDeliveredVersion(
  anchor: RetrievedChunk,
  row: VersionChunk,
): RetrievedChunk {
  return {
    ...anchor,
    articleReference: row.articleReference,
    chunkContent: row.chunkContent,
    chunkId: row.chunkId,
    chunkIndex: row.chunkIndex,
    lexicalScore: 0,
    numeralReference: row.numeralReference,
    pageEnd: row.pageEnd,
    pageStart: row.pageStart,
    sectionTitle: row.sectionTitle,
    semanticScore: anchor.semanticScore,
  };
}

function needsDocumentIdentityAnchor(source: RetrievedChunk): boolean {
  return (
    source.documentType === 'DECRETO_SUPREMO' &&
    !/\bdecreto\s+supremo\b/iu.test(source.documentTitle)
  );
}

interface RetrieveOptions {
  /** Cancelación de esta consulta, propiedad exclusiva del request HTTP. */
  abortSignal?: AbortSignal;
  medicalApplicability?: MedicalLeaveApplicability | null;
  forceContext?: boolean;
  /** Contexto temático de ofertas aceptadas, sin declaraciones del docente. */
  followUpContext?: readonly string[];
  /**
   * Consultas que pueden aportar factores salariales. Se separa del contexto
   * de recuperación para que una propuesta aceptada de otro tema no herede la
   * jornada o la escala de una consulta anterior.
   */
  salaryContextQuestions?: readonly string[];
  /** La persona pregunta por su propio caso; no se usa el atajo de panorama. */
  personalSalary?: boolean;
  /** La conversación está abierta en el módulo legal. */
  legalModule?: boolean;
  /**
   * La conversación está abierta en un módulo legal sin documentos propios.
   * La evidencia relacionada de otros módulos se usa como apoyo, pero la
   * intención y el módulo elegido se conservan: no se declara un cambio de tema.
   */
  legalCrossModule?: boolean;
  /** Nombre visible del módulo elegido, para conservarlo en la respuesta. */
  selectedModuleName?: string | null;
  /**
   * Intención temática principal detectada en el chat general. La recuperación
   * conserva solo la documentación que trata ese proceso y no reparte la
   * respuesta entre módulos que solo comparten vocabulario.
   */
  topicIntent?: TopicIntent | null;
}

@Injectable()
export class RagService {
  private readonly logger = new Logger(RagService.name);

  /** Diagnóstico por turno: se reinicia en `retrieve` y solo alimenta logs. */
  private retrievalDiag: {
    searches: number;
    ms: number;
    errors: string[];
    rawGlobal: number;
    routingGlobal: number;
    rawSelected: number;
    routingSelected: number;
    retrievalScope: string;
  } = {
    searches: 0,
    ms: 0,
    errors: [],
    rawGlobal: 0,
    routingGlobal: 0,
    rawSelected: 0,
    routingSelected: 0,
    retrievalScope: '',
  };

  /** Escritura best-effort: un fallo de diagnóstico nunca rompe el turno. */
  private async persistDiagnostic(
    payload: Record<string, unknown>,
  ): Promise<void> {
    const url = this.config.get<string>('SUPABASE_URL');
    const key = this.config.get<string>('SUPABASE_SERVICE_ROLE_KEY');
    if (
      typeof url !== 'string' ||
      !url.startsWith('http') ||
      typeof key !== 'string' ||
      !key
    ) {
      return;
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2_000);
    try {
      await fetch(`${url}/rest/v1/rpc/record_rag_diagnostic`, {
        method: 'POST',
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ p_payload: payload }),
        signal: controller.signal,
      });
    } catch {
      //Observabilidad no crítica.
    } finally {
      clearTimeout(timeout);
    }
  }

  private async searchTraced(input: Parameters<RetrievalGateway['search']>[0]) {
    const started = Date.now();
    this.retrievalDiag.searches += 1;
    try {
      return await this.gateway.search(input);
    } catch (error) {
      this.retrievalDiag.errors.push(
        error instanceof Error ? error.name : 'unknown',
      );
      throw error;
    } finally {
      this.retrievalDiag.ms += Date.now() - started;
    }
  }

  constructor(
    @Inject(EMBEDDINGS_GATEWAY) private readonly embeddings: EmbeddingsGateway,
    @Inject(SUPABASE_RETRIEVAL_GATEWAY)
    private readonly gateway: RetrievalGateway,
    private readonly config: ConfigService,
  ) {}

  private embed(
    inputs: string[],
    abortSignal?: AbortSignal,
  ): Promise<number[][]> {
    abortSignal?.throwIfAborted();
    return abortSignal
      ? this.embeddings.embed(inputs, INTERACTIVE_AI_LIMITS, abortSignal)
      : this.embeddings.embed(inputs, INTERACTIVE_AI_LIMITS);
  }

  /** Recupera solo la posición de pasajes ya autorizados; mantiene su texto, versión y orden de relevancia. */
  async resolveCoverageOrdinals(
    sources: readonly RetrievedChunk[],
    abortSignal?: AbortSignal,
  ): Promise<readonly RetrievedChunk[]> {
    const load = this.gateway.contextChunksOfVersion?.bind(this.gateway);
    if (!load) return sources;
    const result = [...sources];
    const versions = new Set(sources.map((source) => source.documentVersionId));
    for (const versionId of versions) {
      const group = sources.filter(
        (source) => source.documentVersionId === versionId,
      );
      if (group.length < 2) continue;
      const missing = group.filter((source) => source.chunkIndex === undefined);
      // El adaptador de contexto admite hasta cinco identificadores por lectura.
      for (let i = 0; i < missing.length; i += 5) {
        const batch = missing.slice(i, i + 5);
        const rows = await load({
          versionId,
          chunkIds: batch.map((source) => source.chunkId),
          abortSignal,
        }).catch((): VersionChunk[] => {
          abortSignal?.throwIfAborted();
          return [];
        });
        abortSignal?.throwIfAborted();
        for (const source of batch) {
          const row = rows.find(
            (row) =>
              row.documentVersionId === versionId &&
              row.chunkId === source.chunkId,
          );
          if (row)
            result[sources.indexOf(source)] = {
              ...source,
              chunkIndex: row.chunkIndex,
            };
        }
      }
    }
    return result;
  }

  /**
   * Evidencia del turno. Una pregunta por fechas («¿cuándo se dan los
   * destaques?») se completa además con el cronograma del tema: una tabla de
   * fechas casi nunca es el fragmento más parecido a la pregunta y, sin ella,
   * el modelo respondía con la definición del trámite en lugar de las fechas.
   */
  async retrieve(
    question: string,
    selectedModuleId: string | null,
    priorUserQuestions: string[] = [],
    options: RetrieveOptions = {},
  ): Promise<RetrievalResult> {
    options.abortSignal?.throwIfAborted();
    this.retrievalDiag = {
      searches: 0,
      ms: 0,
      errors: [],
      rawGlobal: 0,
      routingGlobal: 0,
      rawSelected: 0,
      routingSelected: 0,
      retrievalScope: '',
    };
    let result = await this.retrieveEvidence(
      question,
      selectedModuleId,
      priorUserQuestions,
      options,
    );
    options.abortSignal?.throwIfAborted();
    if (
      result.kind === 'no_evidence' &&
      !options.medicalApplicability &&
      isBroadSalaryQuestion(question)
    ) {
      const hash = createHash('sha256')
        .update(question)
        .digest('hex')
        .slice(0, 12);
      const diagnostic = {
        kind: 'no_evidence_salary',
        question_hash: hash,
        searches: this.retrievalDiag.searches,
        search_ms: this.retrievalDiag.ms,
        errors: this.retrievalDiag.errors.join('|') || 'none',
        raw_global: this.retrievalDiag.rawGlobal,
        routing_global: this.retrievalDiag.routingGlobal,
        raw_selected: this.retrievalDiag.rawSelected,
        routing_selected: this.retrievalDiag.routingSelected,
        retrieval_scope: this.retrievalDiag.retrievalScope,
      };
      this.logger.warn(
        `RAG_NO_EVIDENCE_DIAG hash=${hash} searches=${diagnostic.searches} searchMs=${diagnostic.search_ms} errors=${diagnostic.errors}`,
      );
      void this.persistDiagnostic(diagnostic);
    }
    if (options.medicalApplicability) return result;
    if (
      (result.kind === 'evidence' || result.kind === 'topic_change') &&
      !options.legalCrossModule &&
      detectRetrievalScope(question) === 'current' &&
      !exactDocumentReferencesIn(question).length
    ) {
      const context = reviewedAdministrativeContext(
        question,
        result.sources,
        priorUserQuestions.at(-1),
      );
      if (context && this.gateway.contextChunksOfVersion) {
        const { anchor, versionId, chunkIds } = context;
        try {
          const rows = await this.gateway.contextChunksOfVersion({
            abortSignal: options.abortSignal,
            versionId,
            chunkIds,
          });
          options.abortSignal?.throwIfAborted();
          const sources = new Map(
            result.sources.map((source) => [source.chunkId, source]),
          );
          for (const row of rows) {
            if (
              row.documentVersionId === versionId &&
              chunkIds.includes(row.chunkId)
            ) {
              sources.set(row.chunkId, chunkFromDeliveredVersion(anchor, row));
            }
          }
          result = { ...result, sources: [...sources.values()] };
        } catch (error) {
          if (options.abortSignal?.aborted) throw error;
          // Validation decides whether the required documentary context is complete.
        }
      }
    }
    if (result.kind === 'evidence' || result.kind === 'topic_change') {
      const salaryQuestion = withInheritedSalaryFactors(
        question,
        inheritedFactorQuestions(
          question,
          options.salaryContextQuestions ?? priorUserQuestions,
          Boolean(options.forceContext),
        ),
      );
      const profile = salaryQuestionProfile(salaryQuestion);
      if (
        profile.isSalaryQuestion &&
        profile.role === 'docente' &&
        (profile.scale === '1' ||
          /\bnombrad[oa]s?\b.*\bcontratad[oa]s?\b|\bcontratad[oa]s?\b.*\bnombrad[oa]s?\b/iu.test(
            salaryQuestion,
          ))
      ) {
        const anchors = result.sources.filter(
          (source) =>
            /\bprimera\s+escala\s+magisterial\b/iu.test(source.chunkContent) &&
            (profile.year === null || source.issuanceYear === profile.year),
        );
        if (anchors.length && this.gateway.initialChunksOfVersions) {
          try {
            const versions = [
              ...new Set(
                anchors
                  .sort((a, b) => (b.issuanceYear ?? 0) - (a.issuanceYear ?? 0))
                  .map((source) => source.documentVersionId),
              ),
            ].slice(0, 1);
            const rows = await this.gateway.initialChunksOfVersions({
              abortSignal: options.abortSignal,
              limitPerVersion: 4,
              versionIds: versions,
            });
            options.abortSignal?.throwIfAborted();
            const additions = rows.flatMap((row) => {
              const anchor = anchors.find(
                (source) => source.documentVersionId === row.documentVersionId,
              );
              const source =
                anchor &&
                sanitizeRetrievedEvidence(
                  chunkFromDeliveredVersion(anchor, row),
                );
              return source ? [source] : [];
            });
            const scope = detectRetrievalScope(salaryQuestion);
            const evidence = firstScaleRimEvidence(
              withoutExplicitlyRepealedSalarySources(
                [...result.sources, ...additions],
                salaryQuestion,
              ).filter(
                (source) =>
                  profile.year === null || source.issuanceYear === profile.year,
              ),
            );
            // Compare factors against the complete proven provision. Earlier
            // considering clauses in its stored chunk may discuss other regimes.
            const eligible =
              evidence &&
              sourcesEligibleForQuestion(
                withoutExplicitlyRepealedSalarySources(
                  [
                    {
                      ...evidence.sources[0],
                      chunkContent: evidence.statement,
                    },
                  ],
                  salaryQuestion,
                ),
                salaryQuestion,
                scope,
              ).length > 0;
            const ordered = new Map(
              result.sources.map((source) => [source.chunkId, source]),
            );
            for (const source of eligible ? evidence.sources : []) {
              if (
                ordered.has(source.chunkId) ||
                ordered.size < RAG_MAX_DELIVERED_SOURCES
              )
                ordered.set(source.chunkId, source);
            }
            result = { ...result, sources: [...ordered.values()] };
          } catch (error) {
            if (options.abortSignal?.aborted) throw error;
            // Incomplete evidence remains incomplete; never invent a join.
          }
        }
      }
    }
    if (
      (result.kind !== 'evidence' && result.kind !== 'topic_change') ||
      !asksForDates(question)
    ) {
      return result;
    }
    const sources = await this.withScheduleSources(
      question,
      result.sources,
      result.resolvedModule?.id ?? selectedModuleId,
      options.abortSignal,
    );
    options.abortSignal?.throwIfAborted();
    return sources === result.sources ? result : { ...result, sources };
  }

  /**
   * Primero se completa con el cronograma de los documentos ya admitidos como
   * evidencia; si ninguno trae una tabla de fechas del tema, se busca en el
   * módulo de la consulta. Es una mejora: si la lectura falla, la respuesta
   * sigue con la evidencia ya hallada.
   */
  private async withScheduleSources(
    question: string,
    delivered: RetrievedChunk[],
    moduleId: string | null,
    abortSignal?: AbortSignal,
  ): Promise<RetrievedChunk[]> {
    const room = Math.min(
      RAG_MAX_SCHEDULE_ADDITIONS,
      RAG_MAX_DELIVERED_SOURCES - delivered.length,
    );
    if (!delivered.length || room <= 0) return delivered;
    const terms = scheduleTopicTerms(question);
    try {
      const additions =
        (await this.scheduleFromDeliveredDocuments(
          delivered,
          terms,
          abortSignal,
        )) ??
        (await this.scheduleFromModule(
          question,
          delivered,
          terms,
          moduleId,
          abortSignal,
        ));
      return additions.length
        ? withScheduleEvidence(delivered, additions.slice(0, room))
        : delivered;
    } catch (error: unknown) {
      if (abortSignal?.aborted) throw error;
      this.logger.warn(
        `No se pudo completar el cronograma de una consulta por fechas: ${
          error instanceof Error ? error.message : 'error desconocido'
        }`,
      );
      return delivered;
    }
  }

  /**
   * Cuando la recuperación ya encontró un decreto cuya ficha no se identifica
   * como decreto, se lee únicamente el inicio de esa misma versión para
   * verificar su cabecera. Esto permite reparar la cita en memoria sin
   * confiar en títulos contradictorios ni abrir una búsqueda adicional.
   */
  private async identityAnchorsFor(
    sources: RetrievedChunk[],
    abortSignal?: AbortSignal,
  ): Promise<RetrievedChunk[]> {
    if (!this.gateway.initialChunksOfVersions) return [];
    const anchors = new Map<string, RetrievedChunk>();
    for (const source of sources) {
      if (
        needsDocumentIdentityAnchor(source) &&
        !anchors.has(source.documentVersionId)
      ) {
        anchors.set(source.documentVersionId, source);
      }
    }
    if (!anchors.size) return [];
    try {
      const rows = await this.gateway.initialChunksOfVersions({
        abortSignal,
        limitPerVersion: 4,
        versionIds: [...anchors.keys()],
      });
      abortSignal?.throwIfAborted();
      return rows.flatMap((row) => {
        const anchor = anchors.get(row.documentVersionId);
        return anchor ? [chunkFromDeliveredVersion(anchor, row)] : [];
      });
    } catch (error: unknown) {
      if (abortSignal?.aborted) throw error;
      this.logger.warn(
        `No se pudo verificar la identidad documental recuperada: ${
          error instanceof Error ? error.message : 'error desconocido'
        }`,
      );
      return [];
    }
  }

  /**
   * En consultas rurales el PDF puede recuperar el considerando de una norma
   * y dejar el artículo o padrón en el siguiente fragmento. Se leen únicamente
   * los primeros tramos de una versión ya aceptada por la misma búsqueda y se
   * someten después a los filtros normales; no se abre una búsqueda nueva ni
   * se confía en el título como si fuera evidencia.
   */
  private async ruralRemunerationContextFor(
    sources: RetrievedChunk[],
    question: string,
    abortSignal?: AbortSignal,
  ): Promise<RetrievedChunk[]> {
    if (
      !this.gateway.initialChunksOfVersions ||
      (!isRuralAllocationQuestion(question) && !isRuralPadronQuestion(question))
    ) {
      return [];
    }
    const anchors = new Map<string, RetrievedChunk>();
    for (const source of sources) {
      if (
        /\b(?:asignacion|rural|padron|unidocent|multigrado)\b/iu.test(
          source.documentTitle,
        ) &&
        !anchors.has(source.documentVersionId)
      ) {
        anchors.set(source.documentVersionId, source);
      }
    }
    if (!anchors.size) return [];
    try {
      const rows = await this.gateway.initialChunksOfVersions({
        abortSignal,
        limitPerVersion: 4,
        versionIds: [...anchors.keys()],
      });
      abortSignal?.throwIfAborted();
      return rows.flatMap((row) => {
        const anchor = anchors.get(row.documentVersionId);
        return anchor ? [chunkFromDeliveredVersion(anchor, row)] : [];
      });
    } catch (error: unknown) {
      if (abortSignal?.aborted) throw error;
      this.logger.warn(
        `No se pudo completar el contexto rural recuperado: ${
          error instanceof Error ? error.message : 'error desconocido'
        }`,
      );
      return [];
    }
  }

  /** Fragmentos con fechas de los documentos dados, ya saneados. */
  private async datedCandidates(
    sources: RetrievedChunk[],
    abortSignal?: AbortSignal,
  ): Promise<DatedCandidate[]> {
    if (!this.gateway.datedChunksOfVersions) return [];
    const anchors = new Map<string, RetrievedChunk>();
    for (const source of sources) {
      if (!anchors.has(source.documentVersionId)) {
        anchors.set(source.documentVersionId, source);
      }
    }
    const versionOrder = [...anchors.keys()];
    const rows = await this.gateway.datedChunksOfVersions({
      abortSignal,
      limitPerVersion: RAG_SCHEDULE_CHUNKS_PER_VERSION,
      versionIds: versionOrder,
    });
    abortSignal?.throwIfAborted();
    return rows.flatMap((row) => {
      const anchor = anchors.get(row.documentVersionId);
      const chunk = anchor
        ? sanitizeRetrievedEvidence(chunkFromDeliveredVersion(anchor, row))
        : null;
      if (!chunk) return [];
      return [
        {
          chunk,
          chunkIndex: row.chunkIndex,
          dates: distinctDatesIn(chunk.chunkContent).length,
          table: isScheduleTable(chunk.chunkContent),
          version: versionOrder.indexOf(row.documentVersionId),
        },
      ];
    });
  }

  /**
   * Cronograma de los documentos ya entregados. Si la evidencia ya trae una
   * tabla de fechas, se completa con sus fragmentos contiguos (el fragmentado
   * suele partirla); si no, se toma la tabla del tema con más fechas de esos
   * documentos. Un párrafo que remite al «cronograma que se adjunta» trae
   * pocas fechas sueltas y no cuenta como tabla. `null` cuando esos documentos
   * no tienen ninguna tabla del tema: entonces se busca en el módulo.
   */
  private async scheduleFromDeliveredDocuments(
    delivered: RetrievedChunk[],
    terms: string[],
    abortSignal?: AbortSignal,
  ): Promise<RetrievedChunk[] | null> {
    const deliveredChunks = new Set(delivered.map((source) => source.chunkId));
    const candidates = await this.datedCandidates(delivered, abortSignal);
    const deliveredTables = candidates.filter(
      (candidate) =>
        candidate.table && deliveredChunks.has(candidate.chunk.chunkId),
    );
    if (deliveredTables.length) {
      return contiguousSchedule(
        deliveredTables,
        candidates,
        deliveredChunks,
        terms,
      );
    }
    if (
      delivered.some((source) => isScheduleEvidence(source.chunkContent, terms))
    ) {
      return [];
    }
    const [best] = candidates
      .filter(
        (candidate) =>
          candidate.table &&
          !deliveredChunks.has(candidate.chunk.chunkId) &&
          coversScheduleTopic(candidate.chunk.chunkContent, terms, 'any'),
      )
      .sort(
        (left, right) =>
          right.dates - left.dates ||
          left.version - right.version ||
          left.chunkIndex - right.chunkIndex,
      );
    return best
      ? contiguousSchedule([best], candidates, deliveredChunks, terms)
      : null;
  }

  /**
   * Cronograma de otro documento del módulo de la consulta, con una búsqueda
   * canónica («cronograma de destaque 2026: actividades, fechas de inicio y
   * fin»). Solo se acepta una tabla de fechas que nombre cada término del
   * tema —el piso de similitud es más bajo que el general porque una tabla de
   * fechas apenas repite el tema— y se completa con sus fragmentos contiguos.
   */
  private async scheduleFromModule(
    question: string,
    delivered: RetrievedChunk[],
    terms: string[],
    moduleId: string | null,
    abortSignal?: AbortSignal,
  ): Promise<RetrievedChunk[]> {
    if (!moduleId || !terms.length) return [];
    const retrievalScope = detectRetrievalScope(question);
    const year = Number(
      normalizeSpanishText(question).match(/\b(?:19|20)\d{2}\b/u)?.[0] ??
        new Date().getUTCFullYear(),
    );
    const query = scheduleQuery(terms, year);
    const [embedding] = await this.embed([query], abortSignal);
    abortSignal?.throwIfAborted();
    if (embedding?.length !== 1536) return [];
    const deliveredChunks = new Set(delivered.map((source) => source.chunkId));
    const found = sourcesEligibleForQuestion(
      (
        (await this.searchTraced({
          abortSignal,
          embedding,
          matchCount: 10,
          matchThreshold: RAG_SCHEDULE_SEMANTIC_FLOOR,
          query,
          retrievalScope,
          selectedModuleId: moduleId,
        })) ?? []
      )
        .map(sanitizeRetrievedEvidence)
        .filter((source): source is RetrievedChunk => Boolean(source)),
      question,
      retrievalScope,
    ).find(
      (source) =>
        !deliveredChunks.has(source.chunkId) &&
        source.semanticScore >= RAG_SCHEDULE_SEMANTIC_FLOOR &&
        isScheduleEvidence(source.chunkContent, terms, 'all'),
    );
    if (!found) return [];
    abortSignal?.throwIfAborted();
    const candidates = await this.datedCandidates([found], abortSignal);
    const seed = candidates.find(
      (candidate) => candidate.chunk.chunkId === found.chunkId,
    );
    return seed
      ? contiguousSchedule([seed], candidates, deliveredChunks, terms)
      : [found];
  }

  /**
   * Fragmento real de la página pedida dentro de un documento que la consulta
   * ya recuperó. La versión ancla tiene que pertenecer al tipo documental
   * nombrado y, cuando el turno hereda el proceso, tratarlo: la página no
   * autoriza a salir del documento ni del tema. Devuelve null —fail closed—
   * cuando la página no está en el corpus recuperado o el documento no acredita
   * el proceso, y entonces la consulta sigue su flujo normal.
   */
  private async pageEvidenceForRequest(input: {
    abortSignal?: AbortSignal;
    inheritedIntent: TopicIntent | null;
    inheritedProcessChunkIds: ReadonlySet<string>;
    pageReference: PageReference;
    question: string;
    retrievalScope: RetrievalScope;
    sources: RetrievedChunk[];
  }): Promise<RetrievedChunk | null> {
    const fetch = this.gateway.chunksAtPage?.bind(this.gateway);
    if (!fetch) return null;
    const { page, documentType } = input.pageReference;
    const eligible = input.sources
      .map(sanitizeRetrievedEvidence)
      .filter((source): source is RetrievedChunk => Boolean(source))
      .filter(
        (source) =>
          sourcesEligibleForQuestion(
            [source],
            input.question,
            input.retrievalScope,
          ).length > 0,
      )
      .filter((source) =>
        documentType ? documentTypeMatches(source, documentType) : true,
      )
      .filter((source) =>
        input.inheritedIntent
          ? treatsInheritedProcess(
              input.inheritedIntent,
              source,
              input.inheritedProcessChunkIds.has(source.chunkId),
            )
          : true,
      );
    // Entre varios documentos que acreditan el tipo y el proceso, se prefiere el
    // vigente y el más reciente: «página 24 de la RVM» sin número de norma no
    // identifica un archivo concreto y la versión más nueva es la que la persona
    // está consultando. El desempate restante es determinista.
    const anchor = [...eligible].sort(
      (left, right) =>
        Number(right.documentSituation === 'current') -
          Number(left.documentSituation === 'current') ||
        (right.issuanceYear ?? 0) - (left.issuanceYear ?? 0) ||
        right.semanticScore - left.semanticScore ||
        right.lexicalScore - left.lexicalScore ||
        left.chunkId.localeCompare(right.chunkId),
    )[0];
    if (!anchor) return null;
    let rows: VersionChunk[];
    try {
      rows = await fetch({
        abortSignal: input.abortSignal,
        page,
        versionId: anchor.documentVersionId,
      });
      input.abortSignal?.throwIfAborted();
    } catch (error) {
      if (input.abortSignal?.aborted) throw error;
      return null;
    }
    // El primer fragmento que cubre la página puede ser un pie de firma o un
    // membrete que la sanitización descarta; se prueban los siguientes antes de
    // renunciar a la página.
    for (const row of rows) {
      if (
        row.documentVersionId !== anchor.documentVersionId ||
        !coversPage(row, page)
      ) {
        continue;
      }
      // El fragmento de la página hereda la identidad del documento ancla
      // (`chunkFromDeliveredVersion`): la página pertenece al mismo archivo que ya
      // acreditó el tipo y el proceso. Volver a exigir que el texto de la página
      // repita el nombre del trámite descartaría justo las páginas que desarrollan
      // los supuestos sin repetir el título.
      const evidence = sanitizeRetrievedEvidence(
        chunkFromDeliveredVersion(anchor, row),
      );
      if (evidence) return evidence;
    }
    return null;
  }

  /**
   * Paso 2: segundo intento determinista con el tema que el hilo ya abrió. Solo
   * se llama cuando la primera búsqueda no dejó evidencia admisible, el turno no
   * es conversacional y no hay un tema propio que mande. La reformulación no
   * relaja el umbral: la búsqueda usa el mismo `searchBase` y sus resultados
   * pasan por las mismas compuertas que los del primer intento.
   */
  private async retrieveWithContextualRetry(input: {
    abortSignal?: AbortSignal;
    inheritedIntent: TopicIntent | null;
    question: string;
    searchBase: {
      matchCount: number;
      matchThreshold: number;
      retrievalScope: RetrievalScope;
    };
    strongTopicQuery: string | null;
  }): Promise<RetrievedChunk[]> {
    const enabled =
      this.config.get<boolean>('RAG_CONTEXTUAL_RETRY_ENABLED') ?? true;
    if (!enabled || !input.strongTopicQuery) return [];
    const reformulated = buildContextualRetryQuery(
      input.question,
      input.strongTopicQuery,
    );
    if (reformulated === input.question.trim()) return [];
    let embedding: number[] | undefined;
    try {
      [embedding] = await this.embed([reformulated], input.abortSignal);
    } catch (error) {
      if (input.abortSignal?.aborted) throw error;
      return [];
    }
    input.abortSignal?.throwIfAborted();
    if (!embedding || embedding.length !== 1536) return [];
    let sources: RetrievedChunk[];
    try {
      sources = await this.searchTraced({
        abortSignal: input.abortSignal,
        ...input.searchBase,
        embedding,
        query: reformulated,
        selectedModuleId: null,
      });
    } catch (error) {
      if (input.abortSignal?.aborted) throw error;
      return [];
    }
    input.abortSignal?.throwIfAborted();
    contextualRetryMetrics.recordAttempt();
    if (
      retryIndicatesTopicSwitch({
        inheritedIntent: input.inheritedIntent,
        margin: RAG_TOPIC_SWITCH_SCORE_MARGIN,
        question: input.question,
        sources,
      })
    ) {
      contextualRetryMetrics.recordTopicSwitch();
      return [];
    }
    return sources;
  }

  private async retrieveEvidence(
    question: string,
    selectedModuleId: string | null,
    priorUserQuestions: string[],
    options: RetrieveOptions,
  ): Promise<RetrievalResult> {
    options.abortSignal?.throwIfAborted();
    const directReferences = options.legalCrossModule
      ? []
      : exactDocumentReferencesIn(question);
    const topicQuestions = options.followUpContext?.length
      ? [...priorUserQuestions, ...options.followUpContext]
      : priorUserQuestions;
    const hasPrior = topicQuestions.length > 0;
    /**
     * Proceso que el hilo ya abrió, si el turno actual no lo nombra y depende de
     * él. Se calcula una sola vez por consulta: alimenta la expansión canónica,
     * el rescate léxico y la compuerta temática con el mismo valor.
     */
    const inheritedIntent =
      options.topicIntent || options.legalCrossModule
        ? null
        : inheritedTopicIntent(question, priorUserQuestions);
    /**
     * Consulta canónica del proceso heredado y fragmentos que esa búsqueda
     * devolvió. Un fragmento del documento puede no repetir el nombre del
     * proceso («el plazo para presentar la solicitud es de quince días») y aun
     * así responderlo: haber sido recuperado por la consulta del proceso, con
     * el umbral general, es la atribución que se le puede exigir.
     */
    const inheritedProcessQuery =
      processQueriesForIntent(
        inheritedIntent,
        question,
        priorUserQuestions,
      )[0] ?? null;
    let inheritedProcessChunkIds = new Set<string>();
    const auxiliaryHiringDocuments =
      !options.legalCrossModule &&
      !directReferences.length &&
      isAuxiliaryHiringDocumentsFollowUp(question, priorUserQuestions.at(-1));
    // Un seguimiento elíptico (o la respuesta a una aclaración, que completa la
    // pregunta pendiente) se busca con las consultas previas en TODAS las
    // búsquedas: con la pregunta escueta, "¿y el plazo?" coincidía con plazos de
    // otros temas y se declaraba un falso cambio de tema. Una consulta con tema
    // propio se busca tal cual en la global (que es la que detecta el cambio de
    // tema), y con contexto dentro del módulo de la conversación.
    // Los factores salariales que declararon los turnos previos siguen
    // vigentes en la respuesta a una aclaración y en un seguimiento.
    const inheritedFactors = inheritedFactorQuestions(
      question,
      options.salaryContextQuestions ?? priorUserQuestions,
      Boolean(options.forceContext),
    );
    const salaryQuestion = withInheritedSalaryFactors(
      question,
      inheritedFactors,
    );
    // El contexto previo se usa para resolver una elipsis, un deíctico, una
    // referencia documental o un factor salarial heredado. No se arrastra a una
    // consulta sustantiva solo porque el turno anterior fuera del mismo chat.
    const previousDocumentReference =
      /\b(?:primero?|segundo?|tercero?|anterior(?:es)?|mencionad[oa]s?|descargarl[oa]s?|descargal[oa]s?)\b/u.test(
        normalizeSpanishText(question),
      );
    const globalUsesContext =
      hasPrior &&
      (Boolean(options.forceContext) ||
        isEllipticalFollowUp(question) ||
        refersBack(question) ||
        previousDocumentReference ||
        inheritedFactors.length > 0);
    const contextual = contextualQuery(question, topicQuestions);
    const inheritedReferences =
      !directReferences.length && globalUsesContext
        ? ([...priorUserQuestions]
            .reverse()
            .map(exactDocumentReferencesIn)
            .find((references) => references.length > 0) ?? [])
        : [];
    const documentReferences = directReferences.length
      ? directReferences
      : inheritedReferences;
    const incompleteExactReferences = documentReferences.filter(
      (reference) => !reference.complete,
    );
    if (incompleteExactReferences.length) {
      return {
        incompleteExactReferences,
        kind: 'no_evidence',
        topRelevanceScore: null,
      };
    }
    const exactReferences = documentReferences.filter(
      (reference) => reference.complete,
    );
    const retrievalScope = detectRetrievalScope(
      inheritedReferences.length ? contextual : question,
    );
    const medical =
      retrievalScope === 'current' &&
      !exactReferences.length &&
      !options.legalCrossModule
        ? options.medicalApplicability
        : null;
    if (medical?.intent === 'unsupported')
      return { kind: 'no_evidence', topRelevanceScore: null };
    const globalQueryBase = searchableSalaryQuestion(question);
    const globalQuery =
      inheritedFactors.length && !documentReferences.length
        ? searchableSalaryQuestion(salaryQuestion)
        : globalUsesContext
          ? contextual
          : globalQueryBase;
    // Si la pregunta tiene tema propio y no remite al turno anterior, la
    // búsqueda del módulo también usa la pregunta sola. Así un tema nuevo no
    // recibe evidencia del tema anterior solo porque el módulo esté fijado.
    const selectedQuery = globalQuery;
    const queries =
      // Exact retrieval only consumes the global vector; its module view is
      // derived from those same candidates, without a second vector search.
      !exactReferences.length &&
      selectedModuleId &&
      selectedQuery !== globalQuery
        ? [globalQuery, selectedQuery]
        : [globalQuery];
    const embeddings = await this.embed(queries, options.abortSignal);
    options.abortSignal?.throwIfAborted();
    const globalEmbedding = embeddings[0];
    const selectedEmbedding = embeddings.at(-1);

    if (
      !globalEmbedding ||
      globalEmbedding.length !== 1536 ||
      !selectedEmbedding ||
      selectedEmbedding.length !== 1536
    ) {
      throw new Error('RAG_INVALID_QUERY_EMBEDDING');
    }

    const matchCount = this.config.get<number>('RAG_MATCH_COUNT') ?? 5;
    const searchBase = {
      // Holgura para descartar duplicados y fuentes fuera de banda sin quedarse
      // corto; la RPC admite hasta 10.
      matchCount: Math.min(10, matchCount * 2),
      matchThreshold:
        this.config.get<number>('RAG_MATCH_THRESHOLD') ??
        RAG_DEFAULT_MATCH_THRESHOLD,
      retrievalScope,
    };
    let rawGlobalSources: RetrievedChunk[];
    let rawSelectedSources: RetrievedChunk[];
    if (exactReferences.length) {
      // Sin una ruta exacta nunca se degrada a similitud: un doble antiguo o
      // una migración ausente debe producir «sin evidencia», no una norma
      // parecida que aparente responder el número solicitado.
      if (!this.gateway.searchExactReferences) {
        return {
          kind: 'no_evidence',
          missingExactReferences: exactReferences,
          topRelevanceScore: null,
        };
      }
      const exactCandidates = (
        await this.gateway.searchExactReferences({
          abortSignal: options.abortSignal,
          embedding: globalEmbedding,
          matchCount: searchBase.matchCount,
          query: globalQuery,
          referenceKeys: exactReferences.map(
            (reference) => reference.lookupKey,
          ),
          retrievalScope,
        })
      )
        .map(sanitizeRetrievedEvidence)
        .filter((source): source is RetrievedChunk => Boolean(source))
        .filter((source) =>
          exactReferences.some((reference) =>
            sourceMatchesExactDocumentReference(source, reference),
          ),
        );
      const missingExactReferences = exactReferences.filter(
        (reference) =>
          !exactCandidates.some((source) =>
            sourceMatchesExactDocumentReference(source, reference),
          ),
      );
      options.abortSignal?.throwIfAborted();
      if (missingExactReferences.length) {
        return {
          kind: 'no_evidence',
          missingExactReferences,
          topRelevanceScore: null,
        };
      }
      rawGlobalSources = exactCandidates;
      rawSelectedSources = selectedModuleId
        ? exactCandidates.filter((source) =>
            sourceIncludesContext(source, selectedModuleId),
          )
        : [];
    } else {
      const globalSearch = this.searchTraced({
        abortSignal: options.abortSignal,
        ...searchBase,
        embedding: globalEmbedding,
        query: globalQuery,
        selectedModuleId: null,
      });
      const selectedSearch = selectedModuleId
        ? this.searchTraced({
            abortSignal: options.abortSignal,
            ...searchBase,
            embedding: selectedEmbedding,
            query: selectedQuery,
            selectedModuleId,
          })
        : Promise.resolve<RetrievedChunk[]>([]);
      [rawGlobalSources, rawSelectedSources] = await Promise.all([
        globalSearch,
        selectedSearch,
      ]);
      options.abortSignal?.throwIfAborted();

      // Las consultas cotidianas pueden omitir la terminología jurídica que
      // usan los documentos. Las expansiones solo se habilitan por señales
      // inequívocas de la pregunta, se ejecutan en el mismo alcance y módulo,
      // no añaden hechos y no relajan el umbral de admisión de evidencia.
      const canonicalQueries = medical
        ? [
            `licencia por incapacidad temporal descanso médico CITT certificado médico${medical.regime === 'auxiliar' ? ' auxiliar de educación' : medical.regime === 'docente' ? ' profesor' : ''}`,
          ]
        : [
            ...remunerationEvidenceQueries(salaryQuestion),
            ...administrativeEvidenceQueries(question),
            ...evaluationEvidenceQueries(question),
            ...auxiliaryEvidenceQueries(question),
            ...reassignmentEvidenceQueries(question),
            ...temporaryPlacementQueries(question),
            ...rationalizationEvidenceQueries(question),
            ...directorReplacementEvidenceQueries(question),
            ...teacherRequirementsEvidenceQueries(question),
            ...removalEvidenceQueries(question),
            ...teachingPositionEvidenceQueries(salaryQuestion),
            ...legalEvidenceQueries(
              question,
              Boolean(options.legalModule || options.legalCrossModule),
            ),
            // Un seguimiento que no repite el proceso («¿y por causal de
            // salud?», «¿cómo postulo?») recupera con la denominación del
            // proceso que el hilo ya abrió. Aporta vocabulario, no hechos.
            ...processQueriesForIntent(
              inheritedIntent,
              question,
              priorUserQuestions,
            ),
          ].filter((value, index, values) => values.indexOf(value) === index);
      if (canonicalQueries.length) {
        const canonicalEmbeddings = await this.embed(
          canonicalQueries,
          options.abortSignal,
        );
        options.abortSignal?.throwIfAborted();
        const canonicalResults = await Promise.all(
          canonicalQueries.map((canonicalQuery, index) => {
            const embedding = canonicalEmbeddings[index];
            if (!embedding || embedding.length !== 1536) {
              return Promise.resolve({
                global: [] as RetrievedChunk[],
                selected: [] as RetrievedChunk[],
              });
            }
            // La consulta técnica mantiene la búsqueda acotada, pero también
            // revisa el corpus completo. El catálogo puede asociar una norma
            // transversal a otro módulo (por ejemplo, asistencia y jornada),
            // y esa asociación no debe ocultar una fuente que trata de forma
            // directa la pregunta seleccionada.
            return Promise.all([
              this.searchTraced({
                abortSignal: options.abortSignal,
                ...searchBase,
                embedding,
                query: canonicalQuery,
                selectedModuleId: null,
              }),
              selectedModuleId
                ? this.searchTraced({
                    abortSignal: options.abortSignal,
                    ...searchBase,
                    embedding,
                    query: canonicalQuery,
                    selectedModuleId,
                  })
                : Promise.resolve<RetrievedChunk[]>([]),
            ]).then(([global, selected]) => ({ global, selected }));
          }),
        );
        const canonicalGlobalSources = canonicalResults.flatMap(
          (result) => result.global,
        );
        options.abortSignal?.throwIfAborted();
        const inheritedProcessIndex = inheritedProcessQuery
          ? canonicalQueries.indexOf(inheritedProcessQuery)
          : -1;
        if (inheritedProcessIndex >= 0) {
          inheritedProcessChunkIds = new Set(
            (canonicalResults[inheritedProcessIndex]?.global ?? []).map(
              (source) => source.chunkId,
            ),
          );
        }
        const canonicalSelectedSources = canonicalResults.flatMap(
          (result) => result.selected,
        );
        const canonicalSources = selectedModuleId
          ? canonicalSelectedSources
          : canonicalGlobalSources;
        const identityAnchors = medical
          ? []
          : await this.identityAnchorsFor(
              canonicalSources,
              options.abortSignal,
            );
        const ruralContext = medical
          ? []
          : await this.ruralRemunerationContextFor(
              canonicalSources,
              salaryQuestion,
              options.abortSignal,
            );
        if (selectedModuleId) {
          rawSelectedSources = [
            ...rawSelectedSources,
            ...canonicalSources,
            ...identityAnchors,
            ...ruralContext,
          ];
          rawGlobalSources = [...rawGlobalSources, ...canonicalGlobalSources];
        } else {
          rawGlobalSources = [
            ...rawGlobalSources,
            ...canonicalSources,
            ...identityAnchors,
            ...ruralContext,
          ];
        }
      }
    }
    if (medical) {
      // Keep the same retrieval eligibility and selected module; neither title
      // words nor score can authorize a different documentary regime.
      const candidates = (
        selectedModuleId ? rawSelectedSources : rawGlobalSources
      )
        .map(sanitizeRetrievedEvidence)
        .filter((source): source is RetrievedChunk => Boolean(source))
        .filter(
          (source) =>
            source.semanticScore >= searchBase.matchThreshold &&
            (!selectedModuleId ||
              sourceIncludesContext(source, selectedModuleId)),
        );
      const fetch = this.gateway.contextChunksOfVersion?.bind(this.gateway);
      if (!fetch) return { kind: 'no_evidence', topRelevanceScore: null };
      const context = (
        await Promise.all(
          medicalLeaveContextRequests(candidates, medical).map(
            async (request) => {
              const anchor = candidates.find(
                (source) =>
                  source.documentVersionId === request.versionId &&
                  source.documentSituation === 'current',
              )!;
              try {
                const rows = await fetch({
                  ...request,
                  abortSignal: options.abortSignal,
                });
                options.abortSignal?.throwIfAborted();
                return rows
                  .filter(
                    (row) =>
                      row.documentVersionId === request.versionId &&
                      request.chunkIds.includes(row.chunkId),
                  )
                  .map((row) => chunkFromDeliveredVersion(anchor, row));
              } catch (error) {
                if (options.abortSignal?.aborted) throw error;
                return [];
              }
            },
          ),
        )
      ).flat();
      options.abortSignal?.throwIfAborted();
      const sources = validatedMedicalLeaveEvidence(medical, context).flatMap(
        (item) => item.context,
      );
      return sources.length
        ? {
            kind: 'evidence',
            resolvedModule: selectedModuleId
              ? resolveSelectedRootModule(sources, selectedModuleId)
              : null,
            sources,
            topRelevanceScore: topScore(sources),
          }
        : { kind: 'no_evidence', topRelevanceScore: null };
    }
    // «Página 24 de la RVM»: la búsqueda vectorial no puede apuntar a una
    // página. El documento se toma de las fuentes que esta misma consulta ya
    // recuperó —y, si el hilo lo abrió, del proceso heredado— y la página se lee
    // del fragmento real de esa versión. Sin documento identificado no se
    // resuelve la página: basta con el hilo, una referencia exacta o un tipo
    // documental nombrado («RVM»). «Página 12 del documento» en un chat nuevo no
    // señala ningún archivo. Sin fragmento para esa página, el turno sigue el
    // flujo normal.
    const pageReference = pageReferenceIn(question);
    const canResolvePage =
      pageReference !== null &&
      (inheritedIntent !== null ||
        directReferences.length > 0 ||
        pageReference.documentType !== null);
    if (pageReference && canResolvePage) {
      const pageEvidence = await this.pageEvidenceForRequest({
        abortSignal: options.abortSignal,
        inheritedIntent: inheritedIntent ?? options.topicIntent ?? null,
        inheritedProcessChunkIds,
        pageReference,
        question,
        retrievalScope,
        sources: [...rawGlobalSources, ...rawSelectedSources],
      });
      if (pageEvidence) {
        return {
          kind: 'evidence',
          resolvedModule: selectedModuleId
            ? resolveSelectedRootModule([pageEvidence], selectedModuleId)
            : null,
          sources: [pageEvidence],
          topRelevanceScore: pageEvidence.semanticScore,
        };
      }
    }
    // La ruta conserva las asociaciones de todos los documentos pertinentes.
    // La deduplicación interdocumental ocurre solo al armar las fuentes que se
    // entregan al modelo y a la interfaz, nunca antes de decidir el módulo.
    const asksHistoricalComparison =
      salaryQuestionProfile(question).isSalaryQuestion &&
      /\b(?:historico|historicos|antecedentes?|mas reciente|mas antiguo|comparar|ordenados)\b/u.test(
        normalizeSpanishText(question),
      );
    const routingSources = (sources: RetrievedChunk[]): RetrievedChunk[] => {
      const sanitized = reconcileRetrievedDocumentIdentities(
        sources
          .map(sanitizeRetrievedEvidence)
          .filter((source): source is RetrievedChunk => Boolean(source)),
      );
      // En una comparación explícita se conservan las normas de otros años:
      // el orden por vigencia las presenta como históricas, no como vigentes.
      const eligibleSources = asksHistoricalComparison
        ? sanitized
        : withoutExplicitlyRepealedSalarySources(sanitized, salaryQuestion);
      return sourcesWithoutVersionDuplicates(
        byScoreDescending(
          sourcesEligibleForQuestion(
            eligibleSources,
            salaryQuestion,
            retrievalScope,
          ).filter(
            (source) =>
              !isExclusiveExchangeSectionForReassignment(question, source) &&
              (!auxiliaryHiringDocuments ||
                sourceAssociations(source).some(
                  ({ submoduleName }) =>
                    normalizeSpanishText(submoduleName ?? '') ===
                    'contratacion de auxiliares de educacion',
                )),
          ),
        ),
      );
    };
    let globalRoutingSources = routingSources(rawGlobalSources);
    let selectedRoutingSources = routingSources(rawSelectedSources);
    // Derechos, deberes, la ley en general y las modificaciones solo pueden
    // responderse con el texto de la ley o del reglamento. Si esos documentos
    // no están cargados, no se sustituyen por normas que solo los citan.
    const legalSubject = legalTopic(question);
    if (
      (options.legalModule || options.legalCrossModule) &&
      !namesOtherLaw(question) &&
      legalTopicNeedsPrimaryText(legalSubject) &&
      ![...selectedRoutingSources, ...globalRoutingSources].some(
        isPrimaryLegalSource,
      )
    ) {
      return { kind: 'no_evidence', topRelevanceScore: null };
    }
    // Un módulo legal sin documentos propios no debe convertir la consulta en
    // un cambio de tema. Se responde con la evidencia relacionada que sí exista
    // (licencias, PAD, reglamento) y se conserva el módulo elegido; el prompt
    // declara qué texto legal falta.
    if (options.legalCrossModule && selectedModuleId) {
      const candidates = [...selectedRoutingSources, ...globalRoutingSources];
      const legalCandidates = candidates.filter(isLegalSource);
      const coreCandidates = legalCandidates.filter((source) =>
        isCoreLegalEvidence(question, source),
      );
      const pool = coreCandidates.length
        ? coreCandidates
        : legalCandidates.length
          ? legalCandidates
          : candidates;
      const sources = relevantSources(byScoreDescending(pool), matchCount);
      if (sources.length) {
        return {
          kind: 'evidence',
          resolvedModule: {
            id: selectedModuleId,
            name: options.selectedModuleName?.trim() || 'Ley y reglamento',
          },
          sources,
          topRelevanceScore: topScore(sources),
        };
      }
    }
    // Una pregunta salarial general suele mezclar documentos de contratación,
    // CTS y bonificaciones. Si esos fragmentos no contienen la escala general,
    // se busca además la tabla de remuneraciones con una consulta canónica para
    // no responder solo con conceptos adicionales.
    const broadSalaryProfile = salaryQuestionProfile(question);
    if (
      !selectedModuleId &&
      !options.personalSalary &&
      isBroadSalaryQuestion(question) &&
      (broadSalaryProfile.role === null ||
        broadSalaryProfile.role === 'docente')
    ) {
      const salaryQuery =
        'remuneración íntegra mensual RIM docente escala magisterial nivel inicial primaria secundaria EBR EBE EBA ETP';
      const [salaryEmbedding] = await this.embed(
        [salaryQuery],
        options.abortSignal,
      );
      options.abortSignal?.throwIfAborted();
      const asksSalaryComparison =
        prefersCanonicalSalarySources(question) && !exactReferences.length;
      if (salaryEmbedding?.length === 1536) {
        // Una comparación usa una consulta canónica fija: se admite el piso de
        // similitud de las escalas porque la búsqueda libre suele premiar
        // decretos administrativos que solo mencionan "remuneración".
        const canonicalThreshold = asksSalaryComparison
          ? Math.min(
              searchBase.matchThreshold,
              this.config.get<number>('RAG_SCHEDULE_SEMANTIC_FLOOR') ?? 0.3,
            )
          : searchBase.matchThreshold;
        const salarySources = (
          (await this.searchTraced({
            abortSignal: options.abortSignal,
            ...searchBase,
            embedding: salaryEmbedding,
            query: salaryQuery,
            selectedModuleId: null,
          })) ?? []
        ).filter((candidate) => candidate.semanticScore >= canonicalThreshold);
        options.abortSignal?.throwIfAborted();
        const canonicalRouting = routingSources(salarySources);
        globalRoutingSources =
          asksSalaryComparison && canonicalRouting.length
            ? canonicalRouting
            : routingSources([...rawGlobalSources, ...salarySources]);
      }
    }
    // Paso 2: antes del rescate léxico se prueba una reformulación determinista
    // con el tema del hilo. Queda acotado al chat general, turnos con señal de
    // dominio y ausencia total de evidencia admisible: los chats de módulo
    // (Remuneraciones, Contratación, Auxiliares) y las rutas exactas/legales no
    // cambian de comportamiento.
    const retryableDomainTurn =
      !selectedModuleId &&
      !options.legalCrossModule &&
      !options.forceContext &&
      !salaryQuestionProfile(question).isSalaryQuestion &&
      (hasTopicTerm(normalizeSpanishText(question)) ||
        isProcessDependentTurn(question) ||
        isEllipticalFollowUp(question) ||
        refersBack(question));
    if (
      retryableDomainTurn &&
      !globalRoutingSources.length &&
      !selectedRoutingSources.length
    ) {
      const retrySources = await this.retrieveWithContextualRetry({
        abortSignal: options.abortSignal,
        inheritedIntent,
        question,
        searchBase,
        strongTopicQuery: inheritedProcessQuery,
      });
      if (retrySources.length) {
        const merged = routingSources([...rawGlobalSources, ...retrySources]);
        if (merged.length) contextualRetryMetrics.recordImprovement();
        // Estos fragmentos llegaron por la consulta del proceso, así que la
        // compuerta final los admite por procedencia aunque no repitan el
        // nombre del trámite (caso documentado en `treatsInheritedProcess`).
        inheritedProcessChunkIds = new Set([
          ...inheritedProcessChunkIds,
          ...retrySources.map((source) => source.chunkId),
        ]);
        this.logger.debug(
          `contextual_retry candidates=${retrySources.length} improved=${merged.length > 0} metrics=${JSON.stringify(contextualRetryMetrics.snapshot())}`,
        );
        globalRoutingSources = merged;
      }
    }
    if (!globalRoutingSources.length && !selectedRoutingSources.length) {
      // Rescate léxico: si la similitud vectorial no deja ningún candidato,
      // se recuperan los fragmentos con coincidencia de términos de la misma
      // consulta. El umbral semántico se relaja solo para esta comprobación y
      // se exige una coincidencia léxica real y una similitud mínima; si no
      // hay ninguna, el turno sigue siendo «sin evidencia».
      const semanticFloor = Math.max(0.45, searchBase.matchThreshold - 0.05);
      // Las expansiones canónicas traducen una intención ya reconocida a la
      // denominación del corpus. Si la similitud vectorial no deja candidatos,
      // se comprueban esas mismas consultas sin el umbral general, pero solo se
      // admite un fragmento con coincidencia léxica real que trate directamente
      // el concepto pedido. No se relaja el umbral para el resto de resultados.
      const canonicalRescueQueries = [
        ...remunerationEvidenceQueries(question),
        ...administrativeEvidenceQueries(question),
        ...evaluationEvidenceQueries(question),
        ...auxiliaryEvidenceQueries(question),
        ...reassignmentEvidenceQueries(question),
        ...temporaryPlacementQueries(question),
        ...rationalizationEvidenceQueries(question),
        ...teacherRequirementsEvidenceQueries(question),
        ...removalEvidenceQueries(question),
        ...teachingPositionEvidenceQueries(salaryQuestion),
        // El módulo legal necesita el mismo rescate que los otros temas: sin
        // él, un seguimiento ("¿qué autoridad impone destitución?") se queda
        // sin evidencia aunque el Reglamento contenga el artículo.
        ...legalEvidenceQueries(
          question,
          Boolean(options.legalModule || options.legalCrossModule),
        ),
        ...processQueriesForIntent(
          inheritedIntent,
          question,
          priorUserQuestions,
        ),
      ]
        .filter((value, index, values) => values.indexOf(value) === index)
        .slice(0, 8);
      // El proceso heredado del hilo no repite su término en la consulta, así
      // que la comprobación directa contra la pregunta no podría admitir su
      // fragmento. Se evalúa el fragmento, no la pregunta: sigue exigiendo
      // coincidencia léxica real y que la fuente trate el proceso (y, en los
      // procesos compartidos, el régimen de la persona).
      if (canonicalRescueQueries.length) {
        const rescueEmbeddings = await this.embed(
          canonicalRescueQueries,
          options.abortSignal,
        );
        options.abortSignal?.throwIfAborted();
        const rescueSources = await Promise.all(
          canonicalRescueQueries.map((query, index) => {
            const embedding = rescueEmbeddings[index];
            if (!embedding || embedding.length !== 1536) {
              return Promise.resolve<RetrievedChunk[]>([]);
            }
            return this.searchTraced({
              abortSignal: options.abortSignal,
              ...searchBase,
              embedding,
              matchThreshold: 0,
              query,
              selectedModuleId: null,
            });
          }),
        );
        options.abortSignal?.throwIfAborted();
        globalRoutingSources = routingSources(
          rescueSources
            .flat()
            .filter(
              (candidate) =>
                candidate.lexicalScore > 0 &&
                (isDirectAdministrativeEvidence(question, candidate) ||
                  isDirectEvaluationEvidence(question, candidate) ||
                  isDirectAuxiliaryEvidence(question, candidate) ||
                  isDirectRemunerationEvidence(question, candidate) ||
                  isDirectReassignmentEvidence(question, candidate) ||
                  isDirectTemporaryPlacementEvidence(question, candidate) ||
                  (inheritedIntent &&
                    treatsProcessIntent(inheritedIntent, candidate)) ||
                  isDirectRationalizationEvidence(question, candidate) ||
                  isDirectTeachingPositionEvidence(question, candidate) ||
                  ((options.legalModule || options.legalCrossModule) &&
                    !namesOtherLaw(question) &&
                    isCoreLegalEvidence(question, candidate))),
            ),
        );
      }
      const lexicalSearch = (
        embedding: number[],
        query: string,
        moduleId: string | null,
      ) =>
        this.gateway
          .search({
            abortSignal: options.abortSignal,
            ...searchBase,
            embedding,
            matchThreshold: 0,
            query,
            selectedModuleId: moduleId,
          })
          .then((sources) =>
            routingSources(
              sources.filter(
                (candidate) =>
                  candidate.lexicalScore > 0 &&
                  candidate.semanticScore > semanticFloor &&
                  lexicalCoverage(query, candidate.chunkContent),
              ),
            ),
          );
      if (!globalRoutingSources.length && !selectedRoutingSources.length) {
        [globalRoutingSources, selectedRoutingSources] = await Promise.all([
          lexicalSearch(globalEmbedding, globalQuery, null),
          selectedModuleId
            ? lexicalSearch(selectedEmbedding, selectedQuery, selectedModuleId)
            : Promise.resolve([] as RetrievedChunk[]),
        ]);
      }
    }
    if (!globalRoutingSources.length && !selectedRoutingSources.length) {
      return { kind: 'no_evidence', topRelevanceScore: null };
    }

    // Chat general con una intención temática clara: la respuesta se arma solo
    // con la documentación que trata ese proceso (y los fragmentos de su mismo
    // documento), aunque el resto del corpus comparta vocabulario laboral. Si
    // ninguna fuente lo trata, la ausencia se informa por tema; no se ofrece
    // una lista de módulos alternativos.
    //
    // La compuerta también rige para el proceso heredado del hilo: sin ella,
    // «¿y los requisitos?» dentro de un hilo sobre el destaque entregaba
    // requisitos de cualquier otro proceso que compartiera la palabra, con
    // citas válidas pero de tema ajeno.
    const topicIntent = options.topicIntent ?? inheritedIntent;
    const inheritedScope = !options.topicIntent && Boolean(inheritedIntent);
    if (
      !selectedModuleId &&
      topicIntent &&
      !(
        salaryQuestionProfile(salaryQuestion).isSalaryQuestion &&
        topicIntent.id !== 'rural-allocation'
      )
    ) {
      const admits = (source: RetrievedChunk) =>
        inheritedScope
          ? treatsInheritedProcess(
              topicIntent,
              source,
              inheritedProcessChunkIds.has(source.chunkId),
            )
          : // La pregunta nombra el proceso, pero el fragmento puede desarrollar
            // otro trámite del mismo documento: el título de la norma conjunta
            // no basta como evidencia.
            isTopicIntentEvidence(topicIntent, question, source) &&
            belongsToAdmittedProcedure(topicIntent, source);
      const intentSources = globalRoutingSources.filter(admits);
      if (!intentSources.length) {
        return { kind: 'no_evidence', topRelevanceScore: null };
      }
      const versions = new Set(
        intentSources.map((source) => source.documentVersionId),
      );
      // La versión admitida no basta: el resto de sus fragmentos pasa por la
      // misma compuerta. La consolidación por documento elige un representante
      // por versión, así que sin este filtro la cita de la respuesta podía ser
      // justo el fragmento que la compuerta acababa de rechazar (la licencia de
      // otra causal, la sección de la permuta). Un fragmento de la versión que
      // no trata otro proceso sí completa la respuesta: el anexo o el cuadro de
      // plazas del documento no repite el nombre del trámite.
      const evidence = globalRoutingSources.filter(
        (source) =>
          versions.has(source.documentVersionId) &&
          (admits(source) || belongsToAdmittedVersion(topicIntent, source)),
      );
      let sources = relevantSources(evidence, matchCount, salaryQuestion);
      if (topicIntent.id === 'reassignment') {
        // La causal que la persona declaró («mi familia vive allá») debe estar
        // entre los fragmentos entregados: la norma dedica secciones distintas
        // a salud, emergencia, unidad familiar e interés personal.
        const causalSources = byScoreDescending(evidence).filter((source) =>
          isReassignmentCausalEvidence(question, source),
        );
        if (causalSources.length) {
          sources = uniqueSources([
            ...causalSources.slice(0, 2),
            ...sources,
          ]).slice(0, matchCount);
        }
      }
      if (!sources.length) {
        return { kind: 'no_evidence', topRelevanceScore: null };
      }
      return {
        kind: 'evidence',
        resolvedModule: routeSources(evidence).resolvedModule,
        sources,
        topRelevanceScore: topScore(sources),
      };
    }

    if (!selectedModuleId) {
      const route = routeSources(globalRoutingSources);
      // En un panorama salarial general se entregan todas las fuentes
      // salariales pertinentes, aunque la ruta se haya resuelto a un módulo
      // dominante: la tabla de remuneraciones puede estar en otro documento.
      if (
        !options.personalSalary &&
        isBroadSalaryQuestion(question) &&
        hasGeneralSalaryEvidence(globalRoutingSources, retrievalScope)
      ) {
        const sources = relevantSources(
          globalRoutingSources,
          matchCount,
          salaryQuestion,
          1,
        );
        if (sources.length) {
          return {
            kind: 'evidence',
            resolvedModule:
              route.kind === 'resolved' ? route.resolvedModule : null,
            sources,
            topRelevanceScore: topScore(sources),
          };
        }
      }
      if (route.kind === 'ambiguous') {
        // Una consulta salarial general no se convierte en una pregunta por el
        // caso propio: si hay montos recuperados, se responde con el panorama
        // y las condiciones que cambian la cifra. La ambigüedad de módulo no
        // demuestra que las fuentes sean inaplicables. Va antes de elegir un
        // módulo por mención porque el panorama debe conservar todas las
        // fuentes salariales pertinentes.
        if (!options.personalSalary && isBroadSalaryQuestion(question)) {
          const sources = relevantSources(
            globalRoutingSources,
            matchCount,
            salaryQuestion,
            1,
          );
          if (
            sources.length &&
            hasGeneralSalaryEvidence(sources, retrievalScope)
          ) {
            return {
              kind: 'evidence',
              resolvedModule: null,
              sources,
              topRelevanceScore: topScore(sources),
            };
          }
        }

        // Antes de pedir precisión: si la consulta nombra a uno de los módulos
        // en conflicto, ese es el tema real y se responde con su evidencia.
        const namedModule = disambiguateRouteByQuestion(
          question,
          route.modules,
          globalRoutingSources,
        );
        const scopedSources = namedModule
          ? attributableToModule(globalRoutingSources, namedModule.id)
          : [];
        if (namedModule && scopedSources.length) {
          const sources = relevantSources(
            scopedSources,
            matchCount,
            salaryQuestion,
          );
          return {
            kind: 'evidence',
            resolvedModule: namedModule,
            sources,
            topRelevanceScore: topScore(sources),
          };
        }

        const sources = relevantSources(
          globalRoutingSources,
          matchCount,
          salaryQuestion,
        );
        return {
          kind: 'ambiguous',
          modules: route.modules,
          sources,
          topRelevanceScore: topScore(sources),
        };
      }
      const resolvedModule = route.resolvedModule;
      const sources = relevantSources(
        resolvedModule
          ? attributableToModule(globalRoutingSources, resolvedModule.id)
          : globalRoutingSources,
        matchCount,
        salaryQuestion,
      );
      return {
        kind: 'evidence',
        resolvedModule,
        sources,
        topRelevanceScore: topScore(sources),
      };
    }

    const dominantGlobal = withinScoreMargin(
      globalRoutingSources,
      RAG_ROUTING_SCORE_MARGIN,
    );
    const currentRoute = globalRoutingSources.length
      ? routeSources(globalRoutingSources)
      : null;
    const directAdministrativeSources = administrativeEvidenceQueries(question)
      .length
      ? relevantSources(
          byScoreDescending(
            [...selectedRoutingSources, ...globalRoutingSources].filter(
              (source) => isDirectAdministrativeEvidence(question, source),
            ),
          ),
          matchCount,
          question,
        )
      : [];
    // Algunos documentos transversales (por ejemplo, remuneración vacacional)
    // están catalogados bajo Remuneraciones pero nombran expresamente al
    // auxiliar. Si la pregunta y el texto coinciden de forma directa, se
    // conserva la conversación en Auxiliar de educación en vez de convertirla
    // erróneamente en cambio de módulo.
    const directAuxiliarySources = auxiliaryEvidenceQueries(question).length
      ? relevantSources(
          byScoreDescending(
            [...selectedRoutingSources, ...globalRoutingSources].filter(
              (source) => isDirectAuxiliaryEvidence(question, source),
            ),
          ),
          matchCount,
          question,
        ).filter((source) => isDirectAuxiliaryEvidence(question, source))
      : [];
    const directAuxiliaryRoots = new Map<string, string>();
    for (const source of directAuxiliarySources) {
      for (const association of sourceAssociations(source)) {
        if (/^auxiliar de educaci[oó]n$/iu.test(association.rootModuleName)) {
          directAuxiliaryRoots.set(
            association.rootModuleId,
            association.rootModuleName,
          );
        }
      }
    }
    if (directAuxiliaryRoots.size === 1) {
      const [id, name] = [...directAuxiliaryRoots.entries()][0];
      return {
        kind: id === selectedModuleId ? 'evidence' : 'topic_change',
        resolvedModule: {
          id,
          name,
        },
        sources: directAuxiliarySources,
        topRelevanceScore: topScore(directAuxiliarySources),
      };
    }
    const directAdministrativeRoute = directAdministrativeSources.length
      ? routeSources(directAdministrativeSources)
      : null;
    // Una fuente directa evita pedir una precisión innecesaria, pero conserva
    // el módulo que el catálogo le atribuye. Si pertenece a otro módulo, el
    // cambio de tema sigue el flujo normal y nunca se registra bajo el módulo
    // previamente seleccionado.
    if (
      directAdministrativeRoute?.kind === 'resolved' &&
      directAdministrativeRoute.resolvedModule
    ) {
      const resolvedModule = directAdministrativeRoute.resolvedModule;
      return {
        kind:
          resolvedModule.id === selectedModuleId ? 'evidence' : 'topic_change',
        resolvedModule,
        sources: directAdministrativeSources,
        topRelevanceScore: topScore(directAdministrativeSources),
      };
    }
    if (currentRoute) {
      if (
        currentRoute.kind === 'resolved' &&
        currentRoute.resolvedModule &&
        currentRoute.resolvedModule.id !== selectedModuleId &&
        !dominantGlobal.some((source) =>
          sourceIncludesContext(source, selectedModuleId),
        )
      ) {
        const globalScore = topScore(globalRoutingSources);
        const selectedScore = selectedRoutingSources.length
          ? topScore(selectedRoutingSources)
          : null;
        if (
          selectedScore === null ||
          globalScore - selectedScore >= RAG_TOPIC_SWITCH_SCORE_MARGIN
        ) {
          const sources = relevantSources(
            attributableToModule(
              globalRoutingSources,
              currentRoute.resolvedModule.id,
            ),
            matchCount,
            salaryQuestion,
          );
          return {
            kind: 'topic_change',
            resolvedModule: currentRoute.resolvedModule,
            sources,
            topRelevanceScore: topScore(sources),
          };
        }

        const competingCandidates = balancedUniqueSources(
          10,
          withinScoreMargin(globalRoutingSources, RAG_SOURCE_SCORE_MARGIN),
          withinScoreMargin(selectedRoutingSources, RAG_SOURCE_SCORE_MARGIN),
        );
        const competingSources = prepareDelivery(
          uniqueSources(byScoreDescending(competingCandidates)),
          salaryQuestion,
        );
        return {
          kind: 'ambiguous',
          // La ruta conserva ambos temas candidatos aunque sus extractos sean
          // equivalentes; la lista visible no los repite.
          modules: routeSources(competingCandidates).modules,
          sources: competingSources,
          topRelevanceScore: Math.max(globalScore, selectedScore),
        };
      }

      if (
        currentRoute.kind === 'ambiguous' &&
        !dominantGlobal.some((source) =>
          sourceIncludesContext(source, selectedModuleId),
        )
      ) {
        // La consulta puede nombrar el proceso de otro módulo aunque la
        // conversación esté abierta en uno distinto: si nombra uno de los
        // módulos en conflicto, ese es el tema y no corresponde pedir una
        // aclaración (OBS-014).
        const namedModule = disambiguateRouteByQuestion(
          question,
          currentRoute.modules,
          globalRoutingSources,
        );
        if (namedModule) {
          const sources = relevantSources(
            attributableToModule(globalRoutingSources, namedModule.id),
            matchCount,
            salaryQuestion,
          );
          if (sources.length) {
            return {
              kind: 'topic_change',
              resolvedModule: namedModule,
              sources,
              topRelevanceScore: topScore(sources),
            };
          }
        }

        const sources = relevantSources(
          globalRoutingSources,
          matchCount,
          salaryQuestion,
        );
        return {
          kind: 'ambiguous',
          modules: currentRoute.modules,
          sources,
          topRelevanceScore: topScore(sources),
        };
      }
    }

    if (selectedRoutingSources.length) {
      // Subtema dentro del mismo módulo: la evidencia global que pertenece al
      // módulo seleccionado también cuenta ("¿y para una permuta?" dentro de
      // Desplazamientos), no solo la de la búsqueda acotada.
      const sources = relevantSources(
        byScoreDescending([
          ...selectedRoutingSources,
          ...globalRoutingSources.filter((source) =>
            sourceIncludesContext(source, selectedModuleId),
          ),
        ]),
        matchCount,
        salaryQuestion,
      );
      const selectedRoot = resolveSelectedRootModule(sources, selectedModuleId);
      return {
        kind: 'evidence',
        resolvedModule: selectedRoot ?? {
          id: selectedModuleId,
          name: 'Módulo seleccionado',
        },
        sources,
        topRelevanceScore: topScore(sources),
      };
    }

    if (
      currentRoute?.kind === 'resolved' &&
      currentRoute.resolvedModule?.id === selectedModuleId
    ) {
      const sources = relevantSources(
        globalRoutingSources,
        matchCount,
        salaryQuestion,
      );
      return {
        kind: 'evidence',
        resolvedModule: currentRoute.resolvedModule,
        sources,
        topRelevanceScore: topScore(sources),
      };
    }

    if (globalRoutingSources.length) {
      const sources = relevantSources(
        globalRoutingSources,
        matchCount,
        salaryQuestion,
      );
      return {
        kind: 'ambiguous',
        modules: currentRoute?.modules ?? [],
        sources,
        topRelevanceScore: topScore(sources),
      };
    }

    if (isBroadSalaryQuestion(question)) {
      this.retrievalDiag.rawGlobal = rawGlobalSources.length;
      this.retrievalDiag.routingGlobal = globalRoutingSources.length;
      this.retrievalDiag.rawSelected = rawSelectedSources.length;
      this.retrievalDiag.routingSelected = selectedRoutingSources.length;
      this.retrievalDiag.retrievalScope = retrievalScope;
      const hash = createHash('sha256')
        .update(question)
        .digest('hex')
        .slice(0, 12);
      this.logger.warn(
        `RAG_NO_EVIDENCE_DIAG hash=${hash} scope=${retrievalScope} searches=${this.retrievalDiag.searches} searchMs=${this.retrievalDiag.ms} errors=${this.retrievalDiag.errors.join('|') || 'none'} rawGlobal=${rawGlobalSources.length} routingGlobal=${globalRoutingSources.length} rawSelected=${rawSelectedSources.length} routingSelected=${selectedRoutingSources.length}`,
      );
    }
    return { kind: 'no_evidence', topRelevanceScore: null };
  }
}
