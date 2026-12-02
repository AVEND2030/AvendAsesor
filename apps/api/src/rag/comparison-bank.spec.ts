import { causalClarificationFor } from './process-clarification';
import { buildEvidenceUserPrompt } from './prompt.builder';
import { RagService } from './rag.service';
import type { RetrievedChunk } from './retrieval.gateway';
import { comparisonTopicIntents, detectTopicIntent } from './topic-intent';

/**
 * Banco congelado de las comparaciones de la auditoría integral del 27/11
 * (CD-07, D1, E9 y la comparación salarial C17/C19/P10), listo para correr con
 * proveedor mockeado mientras no haya saldo. Ninguna prueba de este archivo
 * llama a un proveedor ni escribe en base de datos.
 *
 * Las preguntas son las del anexo II de
 * `docs/rag/AUDITORIA_INTEGRAL_RAG_20261127.md` (casos 07, 08, 09 y 11), con las
 * variantes que la campaña F1/F2 del 30/11 ejecutó. Las expectativas se
 * verificaron ejecutando las funciones reales de decisión sobre cada turno.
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
});

/**
 * Candidatos congelados de la traza CD-07 del 05/11 (E21): los tres puntajes con
 * artefacto son reales (0.783341 mejor, 0.601903 la norma que faltaba, 0.601286
 * = mejor − 0.000055) y los 21 restantes son relleno sintético, declarado como
 * tal en `rag.service.spec.ts`. Aquí solo se usan para comprobar que la
 * comparación llega al proveedor con las dos normas.
 */
describe('la comparación llega al proveedor con las dos normas (proveedor mockeado)', () => {
  const ROOT = 'Contratación y desplazamientos';
  // Base mínima de un fragmento recuperado: mismos campos obligatorios que
  // devuelve el gateway real, sin depender de la base de datos.
  const BASE_SOURCE = {
    articleReference: 'Artículo 1.',
    chunkContent: 'Artículo 1. Contenido recuperado.',
    chunkId: 'banco-base',
    documentId: 'banco-base-doc',
    documentSituation: 'current' as const,
    documentTitle: 'Norma interna',
    documentVersionId: 'banco-base-version',
    issuanceYear: 2026,
    lexicalScore: 0.5,
    moduleIds: ['banco-modulo-cd07'],
    moduleNames: [ROOT],
    numeralReference: null,
    pageEnd: 1,
    pageStart: 1,
    sectionTitle: 'Artículo 1',
    semanticScore: 0.9,
    versionNumber: 1,
  };
  const topScore = 0.783341;
  const missingScore = 0.601903;
  const targetScore = 0.783341 - 0.000055;

  const chunk = (
    index: number,
    title: string,
    semanticScore: number,
  ): RetrievedChunk => ({
    ...BASE_SOURCE,
    chunkContent: `${title}: contenido de la norma ${index}.`,
    chunkId: `banco-cd07-${index}`,
    documentId: `banco-cd07-doc-${index}`,
    documentTitle: title,
    documentVersionId: `banco-cd07-version-${index}`,
    lexicalScore: 0,
    moduleIds: ['banco-modulo-cd07'],
    moduleNames: [ROOT],
    pageEnd: 3,
    pageStart: 3,
    sectionTitle: 'Destaque y reasignación',
    semanticScore,
  });

  const candidates: RetrievedChunk[] = [
    chunk(0, 'Norma técnica del destaque 2026', topScore),
    chunk(1, 'Norma de reasignación docente 2026', missingScore),
    chunk(2, 'Otra fuente de destaque', targetScore),
    ...Array.from({ length: 21 }, (_, index) =>
      chunk(
        index + 3,
        `Fuente de relleno ${index + 3}`,
        topScore - 0.05 - index / 1000,
      ),
    ),
  ];

  function service(): RagService {
    const embeddings = {
      embed: jest
        .fn()
        .mockResolvedValue(
          candidates.map((_item, index) =>
            Array.from({ length: 1536 }, () => 0.1 + index / 100),
          ),
        ),
    };
    const gateway = {
      search: jest.fn().mockResolvedValue(candidates),
      searchExactReferences: jest.fn().mockResolvedValue([]),
    };
    return new RagService(embeddings, gateway, {
      get: jest.fn((key: string) => (key === 'RAG_MATCH_COUNT' ? 5 : 0.7)),
    } as never);
  }

  const pregunta =
    '¿En qué se diferencian destaque, reasignación y permuta? No sé cuál es temporal.';

  it('entrega las dos normas y las tres figuras en el prompt del modelo', async () => {
    const result = await service().retrieve(pregunta, null);
    if (result.kind !== 'evidence') {
      throw new Error(`Se esperaba evidencia y llegó ${result.kind}`);
    }

    // La reserva por intención mete la norma de destaque aunque su puntaje caiga
    // fuera del top 5 por similitud.
    const titles = result.sources.map((item) => item.documentTitle);
    expect(titles.some((title) => title.includes('destaque'))).toBe(true);
    expect(titles.some((title) => title.includes('reasignación'))).toBe(true);
    expect(result.sources).toHaveLength(5);

    // Lo que vería el proveedor: la pregunta y las dos normas en el bloque de
    // evidencia. Con el proveedor mockeado, esta es la comprobación que se puede
    // hacer sin saldo.
    const prompt = buildEvidenceUserPrompt(pregunta, [], result.sources);
    expect(prompt).toContain('destaque');
    expect(prompt).toContain('reasignación');
    expect(prompt).toContain('permuta');
    for (const source of result.sources) {
      expect(prompt).toContain(source.chunkContent);
    }
  });

  it('sin la reserva el orden por similitud deja una sola figura (contraprueba)', () => {
    const ranked = [...candidates].sort(
      (left, right) => right.semanticScore - left.semanticScore,
    );
    // La norma de reasignación puntúa 0.601903 y queda fuera del top 5: sin la
    // reserva se respondería solo el destaque.
    expect(
      ranked.slice(0, 5).some((item) => item.semanticScore === missingScore),
    ).toBe(false);
  });
});
