import { withoutCitations } from './citations';
import { extractDates, sourceHasDate } from './claim-dates';
import type { RetrievedChunk } from './retrieval.gateway';
import { normalizeSpanishText } from './text-normalization';

/** Viñeta: guion, asterisco, viñeta, raya o número de orden seguidos de espacio. */
export const LIST_ITEM_LINE = /^[ \t\u00A0]*(?:[-*•–—]|\d+[.)])[ \t\u00A0]+/u;

const QUALITY_STOP_WORDS = new Set([
  'acerca',
  'ademas',
  'como',
  'conforme',
  'cuando',
  'desde',
  'donde',
  'esta',
  'este',
  'estos',
  'fuente',
  'informacion',
  'norma',
  'para',
  'porque',
  'puede',
  'respuesta',
  'segun',
  'sobre',
  'tambien',
]);

export function normalizedTerms(value: string): string[] {
  return [
    ...new Set(
      (
        value
          .normalize('NFD')
          .replace(/\p{Diacritic}/gu, '')
          .toLocaleLowerCase('es')
          .match(/[\p{L}\p{N}]{4,}/gu) ?? []
      ).filter((term) => !QUALITY_STOP_WORDS.has(term)),
    ),
  ];
}

export function sourceSupportsClaim(
  claim: string,
  source: RetrievedChunk,
): boolean {
  if (assessClaimSupport(claim, source) === 'contradicted') return false;
  const claimTerms = normalizedTerms(withoutCitations(claim));
  if (!claimTerms.length) return true;

  const sourceTerms = normalizedTerms(source.chunkContent);
  return claimTerms.some((claimTerm) =>
    sourceTerms.some(
      (sourceTerm) =>
        sourceTerm === claimTerm ||
        (claimTerm.length >= 6 &&
          sourceTerm.length >= 6 &&
          (sourceTerm.startsWith(claimTerm.slice(0, 6)) ||
            claimTerm.startsWith(sourceTerm.slice(0, 6)))),
    ),
  );
}

export type ClaimSupport = 'supported' | 'contradicted' | 'unknown';

const QUALIFICATION =
  /\b(?:salvo|excepto|a menos que|siempre que|solo si|unicamente si|se exceptuan?|se dispensa[n]? de)\b/u;
const QUALIFYING_CONTINUATION =
  /^(?:salvo|excepto|a menos que|siempre que|solo si|unicamente si|se exceptuan?|se dispensa[n]? de|sin embargo|no obstante)\b/u;

export function startsWithQualification(source: RetrievedChunk): boolean {
  return QUALIFYING_CONTINUATION.test(
    normalizeSpanishText(source.chunkContent),
  );
}

/**
 * Cuando la fuente impone una condición expresa, una reformulación sin verificar
 * no puede convertirse en regla general. Se admite una oración íntegra de esa
 * fuente, incluida una disposición independiente que tenga su propio enunciado.
 */
export function omitsCitedQualification(
  claim: string,
  source: RetrievedChunk,
  citedContinuation = '',
): boolean {
  const normalized = (value: string) =>
    normalizeSpanishText(value).replace(/[.!?\s]+$/u, '');
  const content = normalized(source.chunkContent);
  const prose = normalized(claimText(claim));
  if (!prose || prose === content) return false;
  const sentences = content.split(/(?<=[.!?])\s+/u).map(normalized);
  const exact = sentences.indexOf(prose);
  if (exact >= 0) {
    const next = sentences[exact + 1] ?? '';
    return (
      QUALIFYING_CONTINUATION.test(next) &&
      next !== normalized(claimText(citedContinuation))
    );
  }
  // Un pasaje de un solo enunciado condicionado no acredita ninguna variante
  // más categórica. Las oraciones sin relación con ese enunciado se evalúan
  // por las comprobaciones ordinarias de citas y contradicción.
  const terms = normalizedTerms(prose);
  return sentences.some((sentence, index) => {
    const match = QUALIFICATION.exec(sentence);
    if (!match) return false;
    const main =
      sentence.slice(0, match.index).trim() ||
      (/^(?:se exceptuan?|se dispensa[n]? de)\b/u.test(sentence)
        ? sentences[index - 1]
        : null) ||
      sentence
        .split(/[,;:]\s*/u)
        .slice(1)
        .join(' ') ||
      sentences[index - 1] ||
      '';
    const ruleTerms = normalizedTerms(main);
    const overlap = terms.filter((term) => ruleTerms.includes(term)).length;
    return overlap >= Math.max(2, Math.ceil(ruleTerms.length * 0.6));
  });
}

/** Una continuación recuperada y contigua también puede restringir la regla citada. */
export function omitsCitedContinuation(
  claim: string,
  evidence: readonly RetrievedChunk[],
  availableSources: readonly RetrievedChunk[] = evidence,
  following?: { claim: string; evidence: readonly RetrievedChunk[] },
): boolean {
  return evidence.some((rule) => {
    const index = rule.chunkIndex;
    if (index === undefined) return false;
    const next = availableSources.find(
      (source) =>
        source.documentVersionId === rule.documentVersionId &&
        source.chunkIndex === index + 1 &&
        (!source.articleReference ||
          !rule.articleReference ||
          source.articleReference === rule.articleReference) &&
        startsWithQualification(source),
    );
    if (!next) return false;
    return omitsCitedQualification(
      claim,
      {
        ...rule,
        chunkContent: `${rule.chunkContent.trim().replace(/[.!?]?$/u, '.')} ${next.chunkContent}`,
      },
      following?.evidence.includes(next) ? following.claim : undefined,
    );
  });
}

/**
 * A bounded textual comparison, not a legal entailment oracle. Keep function
 * words and order: changing polarity is not equivalent to sharing a topic.
 * Other paraphrases and incomplete contexts remain explicitly unverified.
 */
export function assessClaimSupport(
  claim: string,
  source: RetrievedChunk,
): ClaimSupport {
  const tokens = (text: string): string[] =>
    text
      .trim()
      .replace(/\.+$/u, '')
      .normalize('NFD')
      .replace(/\p{Diacritic}/gu, '')
      .toLocaleLowerCase('es')
      .match(/[\p{L}\p{N}]+|\n|[^\s\p{L}\p{N}]/gu) ?? [];
  const requested = tokens(withoutCitations(claim).replace(LIST_ITEM_LINE, ''));
  const polarityWords = new Set(['no', 'nunca', 'jamas', 'tampoco']);
  const withoutPolarity = (words: string[]) =>
    words.filter((word) => !polarityWords.has(word));
  const equal = (left: string[], right: string[]) =>
    left.length === right.length &&
    left.every((word, index) => word === right[index]);
  if (!requested.length) return 'unknown';
  const content = tokens(source.chunkContent);
  // Exact full-content correspondence preserves the complete supplied scope.
  if (equal(requested, content)) return 'supported';
  const requestedBody = withoutPolarity(requested);
  {
    // Do not split source context: a heading or adjacent exception can change
    // which statement applies. A partial alignment is always unknown.
    const original = content;
    // "No solo" and "no únicamente" are focus constructions, not negation
    // of the following proposition. Do not infer polarity for these cases.
    const focus = (words: string[]) =>
      words.some(
        (word, index) =>
          word === 'no' &&
          ['solo', 'solamente', 'unicamente'].includes(words[index + 1] ?? ''),
      );
    if (focus(original) || focus(requested)) return 'unknown';
    if (!equal(requestedBody, withoutPolarity(original))) return 'unknown';
    const originalPolarity = original.filter((word) => polarityWords.has(word));
    const requestedPolarity = requested.filter((word) =>
      polarityWords.has(word),
    );
    if ((originalPolarity.length === 0) !== (requestedPolarity.length === 0)) {
      return 'contradicted';
    }
  }
  return 'unknown';
}

/** Texto de una afirmación sin citas ni número de orden de viñeta. */
function claimText(claim: string): string {
  // El número de orden no es un dato. Solo se retira si va seguido de
  // espacio, para no cortar una fecha o un decimal («13.01.2026»).
  return withoutCitations(claim).replace(LIST_ITEM_LINE, '');
}

/**
 * Las cifras de una afirmación deben figurar completas en el contenido.
 * La identidad o fecha editorial de una norma no acredita un plazo, importe
 * o período de aplicación. Tampoco se admite un número dentro de otro.
 */
function sourceContainsNumber(source: RetrievedChunk, number: string): boolean {
  const contentNumbers: string[] =
    source.chunkContent.match(/\d+(?:[.,]\d+)*/gu) ?? [];
  return contentNumbers.includes(number);
}

/**
 * Fechas completas y cifras de la afirmación (días, plazos, N.° de ley o de
 * artículo) que no figuran en ninguna fuente citada: señal de que el modelo pudo
 * completar de memoria. Una fecha se comprueba entera (día, mes y año) y en
 * cualquiera de sus formas, porque el modelo la escribe «13 de enero de 2026»
 * aunque la fuente diga «13.01.2026». Solo marca el caso para revisión humana;
 * no decide la verdad jurídica.
 */
export function claimNumbersAppearInSources(
  claim: string,
  citedSources: RetrievedChunk[],
): boolean {
  const { dates, rest } = extractDates(claimText(claim));
  return (
    dates.every((date) =>
      citedSources.some((source) => sourceHasDate(source, date)),
    ) &&
    (rest.match(/\d+(?:[.,]\d+)*/gu) ?? []).every((number) =>
      citedSources.some((source) => sourceContainsNumber(source, number)),
    )
  );
}
