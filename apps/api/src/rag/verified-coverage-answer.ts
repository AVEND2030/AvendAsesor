import { MAX_RAG_ANSWER_CHARS } from './rag.constants';
import { citedIndexes } from './citations';
import type { RetrievedChunk } from './retrieval.gateway';
import { normalizeSpanishText } from './text-normalization';
import { isTeacherRequirementsQuestion } from './teacher-requirements-retrieval';
import { isRemovalQuestion } from './removal-retrieval';

const REQUIREMENT_EVIDENCE =
  /\b(?:titulo de profesor|licenciado en educacion|grado (?:academico )?de (?:maestr[oi]a|maestr[oa]|doctor(?:ado|a)?))\b/u;
const REQUIREMENT_CONTEXT =
  /\b(?:requisitos? (?:generales? )?para postular|concurso publico|carrera publica magisterial)\b/u;
/** Fuentes de trámites distintos que mencionan el requisito de paso. */
const REQUIREMENT_OTHER_TOPIC =
  /\b(?:renovaci[oó]n|reasignaci[oó]n|destaque|encargatura|licencia|contrataci[oó]n auxiliares?|nombramiento de auxiliar)\b/u;

const REMOVAL_EVIDENCE =
  /\b(?:suspension en el cargo|cese temporal|destitucion)\b/u;
const REMOVAL_CONTEXT =
  /\b(?:amonestacion escrita|proceso administrativo disciplinario|faltas? graves?|inhabilitacion|doce \(12\) meses|sancion(?:es)?|no procede|se aplica|impone|por resolucion)\b/u;
/** Fuentes de otros temas que pueden enumerar sanciones de paso. */
const REMOVAL_OTHER_TOPIC =
  /\b(?:reasignacion|destaque|encargatura|renovacion|contratacion auxiliares?|exoneracion)\b/u;
// Si compiten varios destinatarios, un extracto no permite determinar por sí
// solo quién recibe la medida. La mera mención del director tampoco lo acredita.
const OTHER_DISCIPLINARY_ACTOR =
  /\b(?:personal administrativo|auxiliar(?:es)?|estudiantes?|alumn[oa]s?)\b/u;
const AUTHORITY_QUESTION = /\b(?:quien|que (?:autoridad|organo|entidad))\b/u;
const AUTHORITY_RELATION =
  /\b(?:impone|sanciona|es competente para|corresponde a)\b/u;

export interface VerifiedCoverageAnswer {
  answer: string;
  sources: readonly RetrievedChunk[];
}

const TEACHING_SCOPE = [
  /\b(?:universitari[oa]s?|universidad(?:es)?)\b/u,
  /\b(?:escuelas?|colegios?|educacion basica|escolar(?:es)?)\b/u,
  /\b(?:privad[oa]s?|particular(?:es)?)\b/u,
  /\b(?:public[oa]s?|estatal(?:es)?)\b/u,
  /\b(?:carrera publica magisterial|cpm)\b/u,
];
const OCCUPATION =
  /\b(?:docentes?|docencia|profesor(?:a|es|as)?|maestr[oa]s?|ensenar|dar clases|carrera publica magisterial|cpm)\b/u;
const OBLIGATION =
  /\b(?:se (?:requiere[n]?|exige[n]?)|debe[n]? (?:tener|contar|acreditar|poseer)|es (?:necesario|obligatorio))\b/u;

// El ámbito se comprueba en el sujeto de la obligación. La institución que
// expide un grado en el complemento no prueba dónde se puede ejercer.
function applicableRequirement(text: string, requested: RegExp[]): boolean {
  for (const clause of text.split(/[.!?;]+/u)) {
    const obligation = OBLIGATION.exec(clause);
    if (!obligation) continue;
    const subject = clause.slice(0, obligation.index);
    if (
      (TEACHING_SCOPE[0].test(subject) && TEACHING_SCOPE[1].test(subject)) ||
      (TEACHING_SCOPE[2].test(subject) && TEACHING_SCOPE[3].test(subject))
    )
      continue;
    const requirement = clause
      .slice(obligation.index + obligation[0].length)
      .trim();
    if (
      requirement &&
      OCCUPATION.test(subject) &&
      requested.every((scope) => scope.test(subject))
    ) {
      return true;
    }
  }
  // Un encabezado o lista puede omitir el verbo. Para una pregunta de ámbito
  // explícito, se necesita una relación expresa entre el supuesto y el requisito.
  return (
    !requested.length &&
    REQUIREMENT_EVIDENCE.test(text) &&
    REQUIREMENT_CONTEXT.test(text)
  );
}

function quotedPassages(
  sources: RetrievedChunk[],
): VerifiedCoverageAnswer | null {
  if (!sources.length) return null;
  const passages: string[] = [];
  for (const source of sources) {
    const text = source.chunkContent.trim().replace(/\s+/gu, ' ');
    // Las citas y el formato interactivo de la respuesta pertenecen al servidor.
    // Si el texto no es representable como extracto, nunca se recorta una excepción.
    if (
      !text ||
      citedIndexes(text).length ||
      /https?:\/\/|[<>`]|\]\(/iu.test(text)
    )
      return null;
    passages.push(`«${text}» [${passages.length + 1}]`);
  }
  const answer = passages.join('\n\n');
  return answer.length <= MAX_RAG_ANSWER_CHARS ? { answer, sources } : null;
}

function verifiedPassages(
  sources: readonly RetrievedChunk[],
  admits: (text: string, source: RetrievedChunk) => boolean,
): VerifiedCoverageAnswer | null {
  const selected = new Set<RetrievedChunk>();
  for (const rule of sources) {
    if (
      !admits(normalizeSpanishText(rule.chunkContent), rule) ||
      selected.has(rule)
    )
      continue;
    // El sentido pertenece a la unidad documental, también cuando la salvedad
    // está antes de la regla o emplea palabras que el clasificador no conoce.
    const related = sources.filter((source) => {
      if (source.documentVersionId !== rule.documentVersionId) return false;
      if (rule.articleReference && source.articleReference)
        return rule.articleReference === source.articleReference;
      if (rule.sectionTitle && source.sectionTitle)
        return rule.sectionTitle === source.sectionTitle;
      return true;
    });
    if (related.length === 1) {
      selected.add(rule);
      continue;
    }
    if (related.some((source) => source.chunkIndex === undefined)) return null;
    const ordered = related.sort(
      (left, right) => left.chunkIndex! - right.chunkIndex!,
    );
    if (
      ordered.some(
        (source, i) =>
          i > 0 && source.chunkIndex !== ordered[i - 1].chunkIndex! + 1,
      )
    )
      return null;
    for (const source of ordered) selected.add(source);
  }
  return quotedPassages([...selected]);
}

export function verifiedTeacherRequirementsAnswer(
  question: string,
  sources: readonly RetrievedChunk[],
): VerifiedCoverageAnswer | null {
  if (!isTeacherRequirementsQuestion(question)) return null;
  const requested = TEACHING_SCOPE.filter((scope) =>
    scope.test(normalizeSpanishText(question)),
  );
  return verifiedPassages(
    sources,
    (text, source) =>
      !REQUIREMENT_OTHER_TOPIC.test(text) &&
      !REQUIREMENT_OTHER_TOPIC.test(
        normalizeSpanishText(source.documentTitle),
      ) &&
      applicableRequirement(text, requested),
  );
}

export function verifiedRemovalAnswer(
  question: string,
  sources: readonly RetrievedChunk[],
): VerifiedCoverageAnswer | null {
  if (!isRemovalQuestion(question)) return null;
  const asksAuthority = AUTHORITY_QUESTION.test(normalizeSpanishText(question));
  return verifiedPassages(sources, (text, source) => {
    const metadata = normalizeSpanishText(
      [source.documentTitle, source.sectionTitle, ...source.moduleNames].join(
        ' ',
      ),
    );
    if (
      REMOVAL_OTHER_TOPIC.test(text) ||
      REMOVAL_OTHER_TOPIC.test(metadata) ||
      OTHER_DISCIPLINARY_ACTOR.test(text) ||
      OTHER_DISCIPLINARY_ACTOR.test(metadata)
    )
      return false;
    if (asksAuthority)
      return (
        AUTHORITY_RELATION.test(text) &&
        /\b(?:sancion(?:es)?|destitucion|cese temporal|suspension)\b/u.test(
          text,
        )
      );
    return REMOVAL_EVIDENCE.test(text) && REMOVAL_CONTEXT.test(text);
  });
}
