/**
 * Cierre de una respuesta cortada por el tope de tokens del proveedor.
 *
 * El proveedor entrega `finish_reason = 'length'` a mitad de una frase, de una
 * palabra o incluso dentro de una referencia (`numeral 11.3.17`). Mostrar ese
 * fragmento tal cual deja una cláusula huérfana; esta función lo cierra en el
 * último límite legítimo y no toca el texto si no lo encuentra.
 */

/** Máximo de texto que se acepta descartar; más que esto no es una cola. */
export const TRUNCATED_ANSWER_MAX_DISCARDED_CHARS = 400;

/**
 * Porción que debe sobrevivir cuando el descarte se lleva más de la mitad del
 * texto: una respuesta corta en viñetas no puede quedar reducida a su saludo.
 */
export const TRUNCATED_ANSWER_MIN_RETAINED_CHARS = 80;

/** Una cita al final (`[1]`, `[2, 3]`) también cierra la frase. */
const CITATION_AT_END = /\[[\d,\s]+\]$/u;

/** Signos que pueden seguir a `!` o `?` sin romper el cierre. */
const TRAILING_CLOSER = /[)\]»"”'’]/u;

/** Palabra previa al punto, incluidas sus abreviaturas (`D.S.`, `art.`). */
const PREVIOUS_TOKEN = /([A-Za-zÁÉÍÓÚÜÑáéíóúüñ.]+)$/u;

/**
 * Abreviaturas del corpus: su punto separa siglas o numeración, no frases. Se
 * comparan sin puntos (`D.S` → `ds`) y en minúsculas.
 */
const ABBREVIATIONS = new Set([
  'ap',
  'art',
  'arts',
  'cap',
  'dr',
  'dra',
  'ds',
  'ej',
  'etc',
  'inc',
  'lic',
  'lit',
  'num',
  'núm',
  'nro',
  'pag',
  'pág',
  'parr',
  'párr',
  'rm',
  'rsg',
  'rvg',
  'rvm',
  'sr',
  'sra',
  'tit',
  'tít',
]);

function isDigit(character: string | undefined): boolean {
  return character !== undefined && character >= '0' && character <= '9';
}

/** ¿El punto en `index` cierra una abreviatura en lugar de una frase? */
function isAbbreviationDot(text: string, index: number): boolean {
  const token = PREVIOUS_TOKEN.exec(text.slice(0, index))?.[1];
  if (!token) return false;
  const normalized = token.replace(/\./gu, '').toLowerCase();
  // Una inicial suelta (`J.`) tampoco cierra una frase.
  return normalized.length === 1 || ABBREVIATIONS.has(normalized);
}

/** Posición del último cierre de frase legítimo, o -1 si no hay ninguno. */ function lastSentenceEnd(
  text: string,
): number {
  for (let index = text.length - 1; index >= 0; index -= 1) {
    const character = text[index];
    if (character === ']') {
      if (CITATION_AT_END.test(text.slice(0, index + 1))) return index;
      continue;
    }
    if (character !== '.' && character !== '!' && character !== '?') continue;
    const next = text[index + 1];
    // Un punto entre dígitos separa partes de un numeral (`11.3.17`), una fecha
    // (`13.01.2026`) o un importe (`S/ 3 300.60`), no frases.
    if (character === '.' && isDigit(text[index - 1]) && isDigit(next))
      continue;
    if (character === '.' && isAbbreviationDot(text, index)) continue;
    // Se conserva el signo y los cierres que lo acompañan (`"?»`).
    let end = index;
    while (end + 1 < text.length && TRAILING_CLOSER.test(text[end + 1])) {
      end += 1;
    }
    const after = text[end + 1];
    if (after !== undefined && !/\s/u.test(after)) continue;
    return end;
  }
  return -1;
}

export interface CleanTruncatedAnswerOptions {
  /**
   * La respuesta salarial ya se formateó como tabla y sus filas se eligieron a
   * partir de la fuente; recortarlas cambiaría importes o dejaría medias filas.
   */
  isSalaryQuestion?: boolean;
}

/**
 * Recorta la cola incompleta de una respuesta truncada hasta el último cierre
 * legítimo. Devuelve el texto intacto cuando no hay cierre, cuando el descarte
 * sería mayor que `TRUNCATED_ANSWER_MAX_DISCARDED_CHARS`, cuando lo descartado
 * forma parte de una tabla Markdown, cuando la respuesta es salarial o cuando
 * reduciría una respuesta corta a su primera frase.
 */
export function cleanTruncatedAnswer(
  text: string,
  options: CleanTruncatedAnswerOptions = {},
): string {
  if (options.isSalaryQuestion) return text;
  const end = lastSentenceEnd(text);
  if (end <= 0) return text;
  const discarded = text.slice(end + 1);
  // Ya termina en un cierre: no hay cola incompleta que quitar.
  if (discarded.trim() === '') return text;
  if (discarded.length > TRUNCATED_ANSWER_MAX_DISCARDED_CHARS) return text;
  // Una tabla se corta por líneas completas o no se corta: eliminar sus filas
  // dejaría una cabecera sin datos.
  if (discarded.includes('|')) return text;
  const retained = text.slice(0, end + 1);
  // Una lista corta de requisitos no se cambia por una sola frase.
  if (
    retained.trim().length < TRUNCATED_ANSWER_MIN_RETAINED_CHARS &&
    discarded.length > text.length / 2
  ) {
    return text;
  }
  return retained.trimEnd();
}
