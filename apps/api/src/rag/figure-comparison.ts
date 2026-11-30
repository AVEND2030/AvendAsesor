import { INTENT_TRIGGERS } from './intent-routing.config';

/**
 * Léxico compartido de comparación entre figuras del desplazamiento docente.
 *
 * La aclaración de causales de la reasignación solo corresponde cuando la
 * consulta se refiere a una figura y a un dato que cambia por motivo. Cuando la
 * persona pide comparar dos figuras distintas —«en qué se diferencian destaque y
 * reasignación»— la respuesta es la comparación y las normas que la sustentan, no
 * la pregunta por la causal (E9/CD-07 de la auditoría integral de 2026-11-27).
 *
 * Se exigen dos condiciones a la vez: una señal de comparación y al menos **dos
 * figuras distintas**. La segunda condición evita que la guarda silencie
 * aclaraciones útiles en preguntas de una sola figura, como «¿los requisitos de
 * la reasignación difieren si soy nombrado o contratado?».
 *
 * Este módulo no importa `process-clarification` ni `topic-intent`: ambos lo
 * consumen, y esos dos módulos sí se importan entre sí a través de los
 * recuperadores de destaque y reasignación. Recibe texto ya normalizado por
 * `normalizeSpanishText`.
 */
const FIGURES: ReadonlyArray<{
  id: 'destaque' | 'reassignment' | 'permuta';
  patterns: readonly RegExp[];
}> = [
  {
    id: 'destaque',
    patterns: [
      INTENT_TRIGGERS.DESTAQUE_NOUN,
      INTENT_TRIGGERS.DESTAQUE_SELF,
      INTENT_TRIGGERS.DESTAQUE_CONJUGATED,
      INTENT_TRIGGERS.DESTAQUE_FIRST_PERSON,
    ],
  },
  {
    id: 'reassignment',
    patterns: [INTENT_TRIGGERS.REASSIGNMENT_SIGNAL],
  },
  {
    id: 'permuta',
    patterns: [/\bpermutas?\b|\bpermutar(?:me|se|nos)?\b/u],
  },
];

/**
 * Señal de comparación, equivalencia o elección entre figuras. No se usa sola:
 * siempre acompaña a la mención de dos figuras distintas, de modo que una
 * pregunta de requisitos sobre una sola figura conserva su aclaración.
 */
const COMPARISON_SIGNAL =
  /\b(?:diferencia(?:n|s|rse|r)?|difieren|difiera|compar\p{L}*|distingu\p{L}*|vs|versus|(?:es|son)\s+lo\s+mismo|compatibles?|conviene(?:n)?(?:\s+mas)?|conveniente(?:s)?|mejor\s+opcion|recomiend\p{L}*|ventajas?|en\s+lugar\s+de|en\s+vez\s+de|elijo|elige)\b|\bcual(?:es)?\b[^?]{0,40}\b(?:es\s+temporal|es\s+mejor|primero)\b/iu;

/**
 * Señales de comparación entre el destaque y la reasignación. Las dos normas
 * responden la comparación, así que la intención no elige una sola: «vs»,
 * «comparame», «es lo mismo», «cuál me recomiendas», «en qué se distinguen» y
 * las diferencias pedidas de cualquier forma.
 *
 * Vivían en `topic-intent.ts`; se mueven aquí para que el enrutamiento de la
 * comparación y la guarda de la aclaración de causales usen exactamente la misma
 * condición. Este módulo es la hoja común: no importa ninguno de los dos.
 */
export const COMPARISON_CUE =
  /\b(?:compar\p{L}*|diferencia(?:s|n|rse)?|en lugar de|en vez de|versus|vs|me conviene|conviene mas|mejor opcion|(?:es|son) lo mismo|compatibles?)\b|\bcual(?:es)?\b[^.?]{0,25}\b(?:conviene|es mejor|solicito|elijo|primero)\b/u;

/**
 * Comparaciones que también se preguntan con otras palabras: «cuál es más
 * conveniente», «cuál me recomiendas», «en qué se distinguen», «cuál tiene más
 * ventajas». El alternante de «cuál» exige dos procesos nombrados en la misma
 * pregunta, así que no se dispara en una consulta de un solo tema.
 */
export const COMPARISON_CUE_EXTENDED =
  /\b(?:recomiend\p{L}*|distingu\p{L}*|distingan|ventajas?|convenient\p{L}*)\b|\bcual(?:es)?\b[^.?]{0,40}\b(?:conviene|es mejor|recomiendas|ventajas|distinguen|solicito|elijo|primero)\b/u;

export function requestsFigureComparison(text: string): boolean {
  const figures = FIGURES.filter((figure) =>
    figure.patterns.some((pattern) => pattern.test(text)),
  ).length;
  if (figures < 2) return false;
  return (
    COMPARISON_CUE.test(text) ||
    COMPARISON_CUE_EXTENDED.test(text) ||
    COMPARISON_SIGNAL.test(text)
  );
}
