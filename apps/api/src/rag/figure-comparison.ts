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
 * Aquí vive también el léxico de **preferencia**: una elección explícita
 * («elijo el destaque», «prefiero reasignarme») no es una comparación, aunque el
 * turno nombre las dos figuras. Antes estaba en `topic-intent.ts` y solo lo
 * consultaba el enrutamiento; la reserva comparativa y la aclaración de causales
 * no lo veían, así que las tres decisiones podían discrepar sobre el mismo turno.
 * Además, elegir la reasignación sin decir la causal silenciaba la pregunta que
 * la norma exige responder.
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

/** Verbos con los que la persona elige uno de los dos procesos. */
const PREFERENCE_VERB =
  '(?:quiero|quisiera|prefiero|preferiria|elijo|necesito|me quedo con|voy por|voy a solicitar)';

const DESTAQUE_PREFERENCE = new RegExp(
  `\\b${PREFERENCE_VERB}\\s+(?:el\\s+|un\\s+)?(?:destaque|destacarme)\\b`,
  'u',
);
const REASSIGNMENT_PREFERENCE = new RegExp(
  `\\b${PREFERENCE_VERB}\\s+(?:la\\s+|una\\s+)?(?:reasignacion|reasignarme)\\b`,
  'u',
);

/** Verbos y objetos con los que la persona rechaza un proceso. */
const REJECTION_VERB =
  '(?:no|nunca|tampoco|ni)\\s+(?:me\\s+)?(?:quiero|quisiera|prefiero|preferiria|elijo|necesito|me\\s+interesa|deseo|solicito|pido|me\\s+quedo\\s+con|voy\\s+(?:por|a\\s+solicitar))';

const REJECTED_DESTAQUE = new RegExp(
  `\\b${REJECTION_VERB}\\s+(?:el\\s+|un\\s+)?(?:destaque|destacarme)\\b`,
  'gu',
);
const REJECTED_REASSIGNMENT = new RegExp(
  `\\b${REJECTION_VERB}\\s+(?:la\\s+|una\\s+)?(?:reasignacion|reasignarme)\\b`,
  'gu',
);

/**
 * Quita la mención del proceso cuando la persona la rechaza: «no quiero la
 * reasignación» no es elegirla. El rechazo puede ir antes o después de la
 * elección, así que se descarta del texto antes de leer la preferencia.
 */
function withoutRejectedProcess(text: string, rejected: RegExp): string {
  return text.replace(rejected, ' ');
}

/**
 * Proceso que la persona elige cuando nombra los dos. Devuelve `null` si no hay
 * preferencia clara, incluida la que se niega o se contrapone.
 */
export function processPreference(
  text: string,
): 'destaque' | 'reassignment' | null {
  const destaque = DESTAQUE_PREFERENCE.test(
    withoutRejectedProcess(text, REJECTED_DESTAQUE),
  );
  const reassignment = REASSIGNMENT_PREFERENCE.test(
    withoutRejectedProcess(text, REJECTED_REASSIGNMENT),
  );
  if (destaque && !reassignment) return 'destaque';
  if (reassignment && !destaque) return 'reassignment';
  return null;
}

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
const COMPARISON_CUE =
  /\b(?:compar\p{L}*|diferencia(?:s|n|rse)?|en lugar de|en vez de|versus|vs|me conviene|conviene mas|mejor opcion|(?:es|son) lo mismo|compatibles?)\b|\bcual(?:es)?\b[^.?]{0,25}\b(?:conviene|es mejor|solicito|elijo|primero)\b/u;

/**
 * Comparaciones que también se preguntan con otras palabras: «cuál es más
 * conveniente», «cuál me recomiendas», «en qué se distinguen», «cuál tiene más
 * ventajas». El alternante de «cuál» exige dos procesos nombrados en la misma
 * pregunta, así que no se dispara en una consulta de un solo tema.
 */
const COMPARISON_CUE_EXTENDED =
  /\b(?:recomiend\p{L}*|distingu\p{L}*|distingan|ventajas?|convenient\p{L}*)\b|\bcual(?:es)?\b[^.?]{0,40}\b(?:conviene|es mejor|recomiendas|ventajas|distinguen|solicito|elijo|primero)\b/u;

/**
 * Disyuntiva con interrogativo: «el destaque o la reasignación, ¿cuál me
 * conviene?». Nombra las dos figuras y usa un verbo de elección, pero todavía no
 * eligió; tratarla como preferencia cerraría la comparación antes de responderla.
 */
const DISJUNCTIVE_CHOICE =
  /\b(?:o|u)\b[^?.]{0,60}\b(?:cual|cuales)\b|\b(?:cual|cuales)\b[^?.]{0,60}\b(?:o|u)\b/u;

/** Hay una señal de comparación, sin mirar cuántas figuras se nombran. */
function hasComparisonSignal(text: string): boolean {
  return (
    COMPARISON_CUE.test(text) ||
    COMPARISON_CUE_EXTENDED.test(text) ||
    COMPARISON_SIGNAL.test(text)
  );
}

/**
 * Comparación sobre una o más figuras del léxico: señal **y dos figuras
 * distintas**. Es la condición que protege la aclaración de causales en
 * preguntas de una sola figura. No mira la preferencia: quien decide cómo
 * tratar una elección explícita es cada consumidor, porque la misma elección
 * significa cosas distintas para el enrutamiento (cerrar el tema) y para la
 * causal de la reasignación (preguntarla si es la figura elegida).
 */
export function requestsFigureComparison(text: string): boolean {
  const figures = FIGURES.filter((figure) =>
    figure.patterns.some((pattern) => pattern.test(text)),
  ).length;
  if (figures < 2) return false;
  return hasComparisonSignal(text);
}

/**
 * Comparación cuando el turno **ya nombró dos figuras por sus propios
 * detectores de proceso** (destaque y reasignación). No repite el conteo —los
 * detectores admiten formas que `FIGURES` no enumera, como «ser destacado» o
 * «trasladarme»— y en cambio aplica la preferencia: quien eligió un proceso no
 * está comparando, salvo que la pregunta siga siendo disyuntiva.
 *
 * Solo la preferencia **positiva** cierra la comparación. Un rechazo suelto
 * («el destaque no me conviene, ¿cuál es la diferencia con la reasignación?»)
 * sigue pidiendo la comparación; cuando el rechazo viene con la elección de la
 * otra figura —«el destaque no me conviene, quiero reasignarme»—, es esa
 * elección la que cierra el tema.
 */
export function comparesNamedFigures(text: string): boolean {
  if (!hasComparisonSignal(text)) return false;
  if (processPreference(text) !== null && !DISJUNCTIVE_CHOICE.test(text)) {
    return false;
  }
  return true;
}
