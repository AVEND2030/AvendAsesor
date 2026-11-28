import { MAX_RAG_ANSWER_CHARS } from './rag.constants';
import { citedIndexes } from './citations';
import type { RetrievedChunk } from './retrieval.gateway';
import { normalizeSpanishText } from './text-normalization';
import { isTeacherRequirementsQuestion } from './teacher-requirements-retrieval';
import { isRemovalQuestion } from './removal-retrieval';

const REQUIREMENT_EVIDENCE =
  /\b(?:t[ií]tulo de profesor|licenciado en educaci[oó]n)\b/u;
const REQUIREMENT_CONTEXT =
  /\b(?:requisitos? generales?|para postular|concurso p[uú]blico|carrera p[uú]blica magisterial|se requiere|se exige)\b/u;
/** Fuentes de trámites distintos que mencionan el requisito de paso. */
const REQUIREMENT_OTHER_TOPIC =
  /\b(?:renovaci[oó]n|reasignaci[oó]n|destaque|encargatura|licencia|contrataci[oó]n auxiliares?|nombramiento de auxiliar)\b/u;

const REMOVAL_EVIDENCE =
  /\b(?:suspensi[oó]n en el cargo|cese temporal|destituci[oó]n del servicio|destituci[oó]n del cargo)\b/u;
const REMOVAL_CONTEXT =
  /\b(?:amonestaci[oó]n escrita|proceso administrativo disciplinario|falta grave|inhabilitaci[oó]n|doce \(12\) meses)\b/u;
/** Fuentes de otros temas que pueden enumerar sanciones de paso. */
const REMOVAL_OTHER_TOPIC =
  /\b(?:reasignaci[oó]n|destaque|encargatura|renovaci[oó]n|contrataci[oó]n auxiliares?|exoneraci[oó]n)\b/u;

export interface VerifiedCoverageAnswer {
  answer: string;
  sources: readonly RetrievedChunk[];
}

// El ámbito de la enseñanza y el centro que expide un título son conceptos
// distintos. Solo el ámbito expresado para el ejercicio docente restringe la ruta.
const TEACHING_ACTIVITY = String.raw`\b(?:docentes?|docencia|profesor(?:a|es|as)?|maestr[oa]s?|ensenar|dar clases|ejercer|trabajar)`;
const AT_INSTITUTION = String.raw`\s+(?:en|de|del|para)(?:\s+(?:el|la|los|las|un|una))?\s+`;
const TEACHING_SCOPES = [
  {
    requested: /\b(?:universitari[oa]s?|universidad(?:es)?)\b/u,
    appliesTo: new RegExp(TEACHING_ACTIVITY + '(?: universitari[oa]s?|' + AT_INSTITUTION + 'universidad(?:es)?)\\b', 'u'),
  },
  {
    requested: /\b(?:privad[oa]s?|particular(?:es)?)\b/u,
    appliesTo: new RegExp(TEACHING_ACTIVITY + '(?: privad[oa]s?|' + AT_INSTITUTION + '(?:sector|colegios?|escuelas?|instituci(?:on|ones)(?: educativas?)?|universidad(?:es)?) (?:privad[oa]s?|particular(?:es)?))\\b', 'u'),
  },
];

function quotedPassages(sources: RetrievedChunk[]): VerifiedCoverageAnswer | null {
  if (!sources.length) return null;
  const passages: string[] = [];
  for (const source of sources) {
    const text = source.chunkContent.trim().replace(/\s+/gu, ' ');
    // Las citas y el formato interactivo de la respuesta pertenecen al servidor.
    // Si el texto no es representable como extracto, nunca se recorta una excepción.
    if (!text || citedIndexes(text).length || /https?:\/\/|[<>`]|\]\(/iu.test(text)) return null;
    passages.push(`«${text}» [${passages.length + 1}]`);
  }
  const answer = passages.join('\n\n');
  return answer.length <= MAX_RAG_ANSWER_CHARS ? {answer, sources} : null;
}

function verifiedPassages(
  sources: readonly RetrievedChunk[],
  evidence: RegExp,
  context: RegExp,
  otherTopic: RegExp,
  requestedScopes: readonly RegExp[] = [],
): VerifiedCoverageAnswer | null {
  const applicable = sources.filter((source) => {
    const text = normalizeSpanishText(source.chunkContent);
    return evidence.test(text) && context.test(text)
      && !otherTopic.test(text) && !otherTopic.test(normalizeSpanishText(source.documentTitle))
      && (!requestedScopes.length || text.split(/[.!?;]+/u).some(
        (clause) => requestedScopes.every(scope => scope.test(clause)) && evidence.test(clause) && context.test(clause),
      ));
  });
  return quotedPassages(applicable);
}

export function verifiedTeacherRequirementsAnswer(
  question: string,
  sources: readonly RetrievedChunk[],
): VerifiedCoverageAnswer | null {
  if (!isTeacherRequirementsQuestion(question)) return null;
  const text = normalizeSpanishText(question);
  const requestedScopes = TEACHING_SCOPES.filter(scope => scope.requested.test(text)).map(scope => scope.appliesTo);
  return verifiedPassages(sources, REQUIREMENT_EVIDENCE, REQUIREMENT_CONTEXT, REQUIREMENT_OTHER_TOPIC, requestedScopes);
}

export function verifiedRemovalAnswer(
  question: string,
  sources: readonly RetrievedChunk[],
): VerifiedCoverageAnswer | null {
  if (!isRemovalQuestion(question)) return null;
  return verifiedPassages(sources, REMOVAL_EVIDENCE, REMOVAL_CONTEXT, REMOVAL_OTHER_TOPIC);
}
