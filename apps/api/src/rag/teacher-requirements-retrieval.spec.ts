import {
  isTeacherRequirementsQuestion,
  requirementsClarificationFor,
  teacherRequirementsEvidenceQueries,
} from './teacher-requirements-retrieval';
import { INTENT_EXPANSIONS } from './intent-routing.config';
import type { ExactDocumentReference } from './legal-reference';
import type { RetrievedChunk } from './retrieval.gateway';

function chunk(content: string, title: string): RetrievedChunk {
  return {
    articleReference: null,
    chunkContent: content,
    chunkId: 'chunk-1',
    documentId: 'doc-1',
    documentSituation: 'current',
    documentTitle: title,
    documentVersionId: 'version-1',
    lexicalScore: 0.5,
    moduleIds: ['module-1'],
    moduleNames: ['Ley y reglamento'],
    numeralReference: null,
    pageEnd: 6,
    pageStart: 6,
    sectionTitle: null,
    semanticScore: 0.9,
    versionNumber: 1,
  };
}

describe('requisitos para ser docente', () => {
  it.each([
    '¿Qué se requiere para ser docente?',
    'qué requisitos se necesita para ser docente educativo',
    '¿Qué necesito para ser profesor?',
    '¿Qué se exige para ser maestra?',
    '¿Cuáles son las condiciones para ser docente?',
    '¿Qué se pide para llegar a ser profesor?',
    '¿qué requisitos para enseñar?',
    '¿qué se necesita para dar clases?',
    '¿qué requisitos para ser licenciado en educación?',
    '¿qué se pide para postular a la CPM?',
  ])('reconoce la pregunta: %s', (question) => {
    expect(isTeacherRequirementsQuestion(question)).toBe(true);
    expect(teacherRequirementsEvidenceQueries(question)).toEqual([
      INTENT_EXPANSIONS.TEACHING_REQUIREMENTS_PROCESS,
    ]);
  });

  it.each([
    '¿Cuánto gana un docente?',
    '¿Qué requisitos hay para una licencia?',
    '¿Qué requisitos se exigen para ser auxiliar de educación?',
    '¿Qué necesito para la contratación docente 2026?',
    '¿Qué se requiere para ser director?',
    '¿Cuáles son los requisitos para un nombramiento?',
    '¿Qué requisitos para una beca de posgrado?',
    '¿qué requisitos para un docente contratado?',
    'hola, ¿cómo estás?',
  ])('no la confunde con otro trámite: %s', (question) => {
    expect(isTeacherRequirementsQuestion(question)).toBe(false);
    expect(teacherRequirementsEvidenceQueries(question)).toEqual([]);
  });

  describe('aclaración de la observación I3', () => {
    const question = '¿Qué se requiere para ser docente?';
    const sources = [
      chunk(
        'Se requiere título de profesor para postular a la Carrera Pública Magisterial.',
        'Ley N 29944, Ley de Reforma Magisterial',
      ),
      chunk('Anexo sobre la encargatura docente.', 'Encargatura docente'),
    ];

    it('ofrece una sola pregunta con las tres acepciones sin citas ni cifras', () => {
      const message = requirementsClarificationFor(
        question,
        sources,
        [],
      )?.message;
      expect(message).toContain('formación docente');
      expect(message).toContain('contratación docente');
      expect(message).toContain('Carrera Pública Magisterial');
      expect(message?.match(/\?/gu)).toHaveLength(1);
      expect(message).not.toMatch(/\[\d+\]|\b\d/u);
      expect(message).not.toMatch(/\b(?:art(?:iculo)?|numeral)\b/u);
      expect(message).not.toContain(sources[0].chunkContent);
    });

    it.each([
      'encargatura',
      'contratación docente',
      'nombramiento',
      'escala salarial',
      'plaza vacante',
      'beca de posgrado',
    ])('reconoce la señal de otro trámite: %s', (tramite) => {
      const rival = chunk(`Anexo sobre ${tramite}.`, 'Otro trámite');
      expect(
        requirementsClarificationFor(question, [sources[0], rival], []),
      ).not.toBeNull();
    });

    it('no actúa si falta la señal de otro trámite', () => {
      expect(
        requirementsClarificationFor(question, [sources[0]], []),
      ).toBeNull();
    });

    it('no actúa con referencia exacta resuelta', () => {
      const complete = { complete: true } as ExactDocumentReference;
      expect(
        requirementsClarificationFor(question, sources, [complete]),
      ).toBeNull();
    });

    it('no actúa con artículo o numeral suelto', () => {
      expect(
        requirementsClarificationFor(
          'Según el artículo 18, ¿qué se requiere para ser docente?',
          sources,
          [],
        ),
      ).toBeNull();
      expect(
        requirementsClarificationFor(
          '¿Qué se requiere para ser docente, numeral 2.1?',
          sources,
          [],
        ),
      ).toBeNull();
    });

    it('no actúa si la pregunta no es de requisitos generales', () => {
      expect(
        requirementsClarificationFor(
          '¿Qué requisitos hay para una licencia?',
          sources,
          [],
        ),
      ).toBeNull();
    });
  });

  it('la expansión nombra el contenido, no un documento concreto', () => {
    const [query] = teacherRequirementsEvidenceQueries(
      '¿Qué se requiere para ser docente?',
    );
    expect(query).toContain('título de profesor');
    expect(query).toContain('licenciado en educación');
    expect(query).toContain('Ley 29944');
    // No apunta a un ID ni a un título de archivo: si el documento cambia,
    // otra fuente con el mismo contenido puede responder.
    expect(query).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/iu);
    expect(query).not.toContain('.pdf');
    // Robustez: la expansión es vocabulario (incluye el nombre de la norma),
    // pero no un identificador: sin id, versión, ruta de storage ni número de
    // resolución. Si la norma cambia, otra con el mismo contenido responde.
    expect(query).not.toMatch(/\b(?:version|storage|uuid|id)[_:\s-]/iu);
    expect(query).not.toMatch(/\b\d{3,4}-\d{4}\b/u);
  });
});
