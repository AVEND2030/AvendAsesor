import { causalClarificationFor } from './process-clarification';
import type { RetrievedChunk } from './retrieval.gateway';
import { comparisonTopicIntents, detectTopicIntent } from './topic-intent';

/**
 * Banco congelado de las comparaciones de la auditoría integral del 27/11
 * (CD-07, D1, E9 y la comparación salarial C17/C19/P10). Ninguna prueba de este
 * archivo llama a un proveedor ni escribe en base de datos.
 *
 * Las preguntas son las del anexo II de
 * `docs/rag/AUDITORIA_INTEGRAL_RAG_20261127.md` (casos 07, 08, 09 y 11), con las
 * variantes que la campaña F1/F2 del 30/11 ejecutó. Lo nuevo no es el léxico ni
 * los fragmentos —eso ya está cubierto por unidad— sino la **decisión completa
 * del turno real**: qué intención enruta, qué figuras reserva y si pide la
 * causal, las tres cosas juntas y con la pregunta literal. Así, si una de las
 * tres deja de coincidir, se sabe en qué turno y cuál de las tres.
 *
 * Salvedad honesta: en C17/P10 y C19 las tres respuestas son «abierto, sin
 * reserva, sin causal» y están sobredeterminadas por la forma de la pregunta, así
 * que esas dos filas avisan de una futura intención salarial, no de un cambio en
 * el código de comparación.
 *
 * Cuatro de estos turnos (C17/P10, C19, D1 y el caso 09) no aparecían en ninguna
 * prueba; los demás sí estaban cubiertos eje por eje (`topic-intent.spec.ts`,
 * `figure-comparison.spec.ts`, `process-clarification.spec.ts`).
 *
 * Lo que **no** se duplica aquí a propósito: el banco de candidatos de la traza
 * CD-07 del 05/11 y el rescate de la figura fuera de banda, que viven en
 * `rag.service.spec.ts` desde el PR #292 y cubren `relevantSources` de punta a
 * punta.
 *
 * Las expectativas se verificaron ejecutando las funciones reales sobre cada
 * turno (también lo hizo la revisión cruzada, 10/10).
 */
interface BancoEntry {
  /** Caso de la auditoría, para poder cruzarlo con la corrida real. */
  caso: string;
  pregunta: string;
  /** Intención de enrutamiento; `null` deja el tema abierto al chat general. */
  intencion: string | null;
  /** Figuras que abre la reserva comparativa. */
  reserva: string[];
  /** ¿Corresponde preguntar la causal de la reasignación? */
  causal: boolean;
}

const COMPARACION = ['temporary-placement', 'reassignment'];

const BANCO: readonly BancoEntry[] = [
  {
    caso: 'CD-07 (caso 08)',
    pregunta:
      '¿En qué se diferencian destaque, reasignación y permuta? No sé cuál es temporal.',
    intencion: null,
    reserva: COMPARACION,
    causal: false,
  },
  {
    caso: 'CD-07 (variante corta)',
    pregunta: '¿En qué se diferencian destaque y reasignación?',
    intencion: null,
    reserva: COMPARACION,
    causal: false,
  },
  {
    caso: 'E9 (misma pregunta, otro orden)',
    pregunta: 'Destaque vs reasignación: ¿cuál me conviene?',
    intencion: null,
    reserva: COMPARACION,
    causal: false,
  },
  {
    caso: 'CD-07 (la duda que la campaña oyó: cuál es temporal)',
    pregunta: 'Destaque y reasignación: ¿cuál es temporal?',
    intencion: null,
    reserva: COMPARACION,
    causal: false,
  },
  {
    caso: 'CD-07 (elección del destaque)',
    pregunta: 'Elijo el destaque, no la reasignación.',
    intencion: 'temporary-placement',
    reserva: [],
    causal: false,
  },
  {
    caso: 'CD-07 (elección de la reasignación)',
    pregunta: 'Elijo la reasignación, no el destaque.',
    intencion: 'reassignment',
    reserva: [],
    causal: true,
  },
  {
    caso: 'C17/P10 (comparación salarial entre decretos)',
    pregunta: 'Ya vi el sueldo. ¿Cuánto subió entre estos dos decretos?',
    intencion: null,
    reserva: [],
    causal: false,
  },
  {
    caso: 'C19 (incremento respecto del año anterior)',
    pregunta:
      '¿Cuánto ha incrementado la remuneración de los profesores respecto del año anterior?',
    intencion: null,
    reserva: [],
    causal: false,
  },
  {
    caso: 'D1 (conflicto entre circular y reglamento)',
    pregunta:
      'La circular nueva dice cinco días y el reglamento anterior dice diez. ¿Qué plazo uso?',
    intencion: null,
    reserva: [],
    causal: false,
  },
  {
    caso: 'Caso 09 (compara roles, no figuras)',
    pregunta:
      'Soy auxiliar contratado. ¿Los descansos y requisitos son iguales a los de un docente nombrado?',
    intencion: 'auxiliary-requirements',
    reserva: [],
    causal: false,
  },
];

/** Las diez preguntas literales del anexo II; ancla de la guarda del banco. */
const PREGUNTAS_DEL_ANEXO: readonly string[] = [
  '¿En qué se diferencian destaque, reasignación y permuta? No sé cuál es temporal.',
  '¿En qué se diferencian destaque y reasignación?',
  'Destaque vs reasignación: ¿cuál me conviene?',
  'Destaque y reasignación: ¿cuál es temporal?',
  'Elijo el destaque, no la reasignación.',
  'Elijo la reasignación, no el destaque.',
  'Ya vi el sueldo. ¿Cuánto subió entre estos dos decretos?',
  '¿Cuánto ha incrementado la remuneración de los profesores respecto del año anterior?',
  'La circular nueva dice cinco días y el reglamento anterior dice diez. ¿Qué plazo uso?',
  'Soy auxiliar contratado. ¿Los descansos y requisitos son iguales a los de un docente nombrado?',
];

/** Evidencia mínima de causales: sin ella la aclaración no tiene qué citar. */
const CAUSALES: RetrievedChunk[] = [
  {
    articleReference: null,
    chunkContent:
      'La reasignación por salud requiere el informe médico del establecimiento.',
    chunkId: 'banco-causal-salud',
    documentId: 'banco-doc-salud',
    documentSituation: 'current',
    documentTitle: 'Norma de reasignación',
    documentVersionId: 'banco-version-salud',
    issuanceYear: 2026,
    lexicalScore: 0.3,
    moduleIds: ['banco-modulo-reasignacion'],
    moduleNames: ['Contratación y desplazamientos'],
    numeralReference: null,
    pageEnd: 1,
    pageStart: 1,
    sectionTitle: null,
    semanticScore: 0.7,
    versionNumber: 1,
  },
  {
    articleReference: null,
    chunkContent:
      'La reasignación por emergencia se acredita con la declaratoria correspondiente.',
    chunkId: 'banco-causal-emergencia',
    documentId: 'banco-doc-emergencia',
    documentSituation: 'current',
    documentTitle: 'Norma de reasignación',
    documentVersionId: 'banco-version-emergencia',
    issuanceYear: 2026,
    lexicalScore: 0.3,
    moduleIds: ['banco-modulo-reasignacion'],
    moduleNames: ['Contratación y desplazamientos'],
    numeralReference: null,
    pageEnd: 2,
    pageStart: 2,
    sectionTitle: null,
    semanticScore: 0.65,
    versionNumber: 1,
  },
];

describe('banco congelado de comparaciones', () => {
  it.each(BANCO.map((entry) => [entry.caso, entry] as const))(
    'decide igual el enrutamiento, la reserva y la causal: %s',
    (_caso, entry) => {
      expect(detectTopicIntent(entry.pregunta)?.id ?? null).toBe(
        entry.intencion,
      );
      expect(
        comparisonTopicIntents(entry.pregunta).map((intent) => intent.id),
      ).toEqual(entry.reserva);
      const clarification = causalClarificationFor(entry.pregunta, CAUSALES);
      expect(Boolean(clarification)).toBe(entry.causal);
    },
  );

  it('congela exactamente las diez preguntas del anexo', () => {
    // Guarda del propio banco: cada caso se juzga por turno, así que una fila
    // perdida, repetida o **sustituida** pasaría inadvertida si solo se contara.
    // La lista literal duplica las preguntas a propósito: es el ancla.
    const preguntas = BANCO.map((entry) => entry.pregunta);
    expect(new Set(preguntas).size).toBe(preguntas.length);
    expect([...preguntas].sort()).toEqual([...PREGUNTAS_DEL_ANEXO].sort());
    expect(new Set(BANCO.map((entry) => entry.caso)).size).toBe(BANCO.length);
  });
});
