import {
  causalClarificationFor,
  causalsInEvidence,
  causalsInQuestion,
} from './process-clarification';
import type { RetrievedChunk } from './retrieval.gateway';

function chunk(overrides: Partial<RetrievedChunk> = {}): RetrievedChunk {
  return {
    articleReference: null,
    chunkContent:
      'Para la reasignación por salud se presenta la solicitud con el informe médico.',
    chunkId: 'chunk-1',
    documentId: 'document-1',
    documentSituation: 'current',
    documentTitle: 'Norma interna',
    documentVersionId: 'version-1',
    issuanceYear: 2025,
    lexicalScore: 0.3,
    moduleIds: ['module-a'],
    moduleNames: ['Módulo A'],
    numeralReference: null,
    pageEnd: 1,
    pageStart: 1,
    sectionTitle: null,
    semanticScore: 0.7,
    versionNumber: 1,
    ...overrides,
  };
}

const SALUD = chunk({
  chunkContent:
    'La reasignación por salud requiere el informe médico del establecimiento.',
});
const EMERGENCIA = chunk({
  chunkContent:
    'La reasignación por emergencia se acredita con la declaratoria correspondiente.',
  chunkId: 'chunk-2',
  documentVersionId: 'version-2',
});
const VIOLENCIA = chunk({
  chunkContent:
    'La reasignación por violencia familiar se sustenta con la denuncia o medida de protección.',
  chunkId: 'chunk-3',
  documentVersionId: 'version-3',
});

describe('causalsInQuestion', () => {
  it('reconoce la causal escrita, con o sin tildes', () => {
    expect(
      causalsInQuestion('¿Qué piden para la reasignación por salud?'),
    ).toEqual(['salud']);
    expect(
      causalsInQuestion('Reasignación por interes personal: requisitos'),
    ).toEqual(['interes-personal']);
  });

  it('no confunde el tema general con una causal', () => {
    expect(
      causalsInQuestion('¿Cuáles son los requisitos de la reasignación?'),
    ).toEqual([]);
  });
});

describe('causalsInEvidence', () => {
  it('lista las causales distintas que la evidencia distingue', () => {
    expect(causalsInEvidence([SALUD, EMERGENCIA, VIOLENCIA])).toEqual([
      'salud',
      'emergencia',
      'violencia',
    ]);
  });

  it('no repite la causal presente en varias fuentes', () => {
    expect(causalsInEvidence([SALUD, SALUD])).toEqual(['salud']);
  });
});

describe('causalClarificationFor', () => {
  it('pide la causal cuando la consulta es general y la evidencia se divide por causal', () => {
    const clarification = causalClarificationFor(
      '¿Cuáles son los requisitos de la reasignación?',
      [SALUD, EMERGENCIA],
    );

    expect(clarification?.message).toContain('motivo');
    expect(clarification?.message).toContain('salud');
    expect(clarification?.message).toContain('emergencia');
    // Una sola pregunta: la causal que decide el trámite.
    expect(clarification?.message.match(/\?/gu)).toHaveLength(1);
  });

  it('no pregunta cuando la consulta ya nombra su causal', () => {
    expect(
      causalClarificationFor('¿Qué piden para la reasignación por salud?', [
        SALUD,
        EMERGENCIA,
      ]),
    ).toBeNull();
  });

  it('mantiene la pregunta de causal cuando la persona ya eligió el proceso', () => {
    // Elegir la reasignación y nombrar además el destaque no es comparar: falta
    // la causal, que decide los requisitos. Antes la guarda contaba dos figuras
    // y una señal («elijo») y silenciaba la pregunta.
    const clarification = causalClarificationFor(
      'Elijo la reasignacion, no el destaque.',
      [SALUD, EMERGENCIA],
    );
    expect(clarification).not.toBeNull();
    expect(clarification?.message).toContain('causal');
  });

  it('no pregunta la causal de la reasignación a quien eligió el destaque', () => {
    expect(
      causalClarificationFor('Elijo el destaque, no la reasignacion.', [
        SALUD,
        EMERGENCIA,
      ]),
    ).toBeNull();
  });

  it('pide la causal cuando solo nombró una figura, aunque ya haya elegido', () => {
    expect(
      causalClarificationFor('Quiero reasignarme por motivos de mi familia.', [
        SALUD,
        EMERGENCIA,
      ]),
    ).toBeNull();
    const clarification = causalClarificationFor('Quiero reasignarme.', [
      SALUD,
      EMERGENCIA,
    ]);
    expect(clarification).not.toBeNull();
    expect(clarification?.message).toContain('causal');
  });

  it('no corta una consulta de elegibilidad para otra UGEL', () => {
    expect(
      causalClarificationFor(
        '¿Un auxiliar puede pedir reasignación para irse a otra UGEL?',
        [SALUD, EMERGENCIA],
      ),
    ).toBeNull();
  });

  it('no pregunta cuando la consulta pide la norma del proceso', () => {
    // «¿Cuál es la norma técnica de la reasignación?» se responde con la norma
    // que el corpus identifica; pedir la causal dejaría sin contestar la
    // identidad pedida.
    expect(
      causalClarificationFor(
        '¿Cuál es la norma técnica para la reasignación?',
        [SALUD, EMERGENCIA],
      ),
    ).toBeNull();
    expect(
      causalClarificationFor('¿Qué norma regula la reasignación docente?', [
        SALUD,
      ]),
    ).toBeNull();
    expect(
      causalClarificationFor('¿Cuál es la base legal de la reasignación?', [
        SALUD,
      ]),
    ).toBeNull();
  });

  it('conserva la aclaración cuando la norma solo se menciona como fuente', () => {
    // «Qué requisitos pide la norma» no pregunta por la identidad de la norma:
    // sigue dependiendo de la causal.
    expect(
      causalClarificationFor(
        '¿Qué requisitos pide la norma para la reasignación?',
        [SALUD, EMERGENCIA],
      ),
    ).not.toBeNull();
    expect(
      causalClarificationFor('¿Qué plazo fija la norma para la reasignación?', [
        SALUD,
        EMERGENCIA,
      ]),
    ).not.toBeNull();
    // «Procedimiento» forma parte del nombre de la norma: preguntar por la
    // norma del procedimiento sigue siendo preguntar cuál es la norma.
    expect(
      causalClarificationFor(
        '¿Cuál es la norma técnica del procedimiento de reasignación?',
        [SALUD, EMERGENCIA],
      ),
    ).toBeNull();
    // Las etapas son parte del nombre de la norma, no un dato que cambie con la
    // causal: la identidad de la norma se responde con la norma.
    expect(
      causalClarificationFor(
        '¿Cuál es la norma técnica de las etapas de la reasignación?',
        [SALUD, EMERGENCIA],
      ),
    ).toBeNull();
  });

  it('conserva la aclaración para un pedido de requisitos sin causal', () => {
    expect(
      causalClarificationFor('¿Qué debo solicitar para la reasignación?', [
        SALUD,
        EMERGENCIA,
      ])?.message,
    ).toContain('causal');
  });

  it('pide la causal aunque solo llegue una regla especial', () => {
    const clarification = causalClarificationFor(
      '¿Cuáles son los requisitos de la reasignación?',
      [SALUD],
    );

    expect(clarification?.message).toContain('salud');
    expect(clarification?.message.match(/\?/gu)).toHaveLength(1);
  });

  it('no pregunta cuando la consulta compara dos figuras distintas', () => {
    // E9/CD-07: la persona pide la diferencia entre figuras, no un requisito que
    // cambie según el motivo. La aclaración dejaría la comparación sin respuesta
    // y el turno sin citas.
    for (const question of [
      '¿En qué se diferencian destaque, reasignación y permuta? No sé cuál es temporal.',
      '¿Cuál es la diferencia entre destaque y reasignación docente?',
      '¿La reasignación y el destaque son lo mismo?',
      'Destaque vs reasignación: ¿cuál me conviene?',
      '¿En qué difieren el destaque y la reasignación?',
      '¿Qué distingue al destaque de la reasignación?',
      '¿Qué me recomiendas, el destaque o la reasignación?',
      '¿Qué diferencia hay entre destacarme y reasignarme?',
      '¿Cuál es temporal, el destaque o la reasignación?',
      '¿Cuál es mejor, el destaque o la reasignación?',
      // Requisitos de dos figuras comparados entre sí: la comparación manda y
      // los requisitos dependientes de causal no se presentan como regla general.
      '¿Los requisitos del destaque difieren de los de la reasignación?',
    ]) {
      expect(causalClarificationFor(question, [SALUD, EMERGENCIA])).toBeNull();
    }
  });

  it('conserva la aclaración cuando la consulta trata una sola figura', () => {
    // La guarda de comparación exige dos figuras: estos pedidos siguen
    // dependiendo del motivo aunque usen el léxico de comparación.
    for (const question of [
      '¿Los requisitos de la reasignación difieren si soy nombrado o contratado?',
      '¿En qué se diferencia la reasignación para nombrados y contratados?',
      'Soy docente distinguido, ¿qué requisitos tengo para reasignarme?',
      '¿Cómo comparo mis requisitos de reasignación según mi UGEL?',
      '¿Cuál es el plazo de la reasignación o del destaque?',
    ]) {
      expect(
        causalClarificationFor(question, [SALUD, EMERGENCIA])?.message,
      ).toContain('causal');
    }
  });

  it('la comparación manda en una consulta mixta de requisitos y figuras', () => {
    // Decisión explícita: si la persona mezcla un pedido de requisitos con una
    // comparación, se responde la comparación; los requisitos dependientes de la
    // causal no se presentan como regla general.
    expect(
      causalClarificationFor(
        '¿Cuáles son los requisitos de la reasignación y en qué se diferencia del destaque?',
        [SALUD, EMERGENCIA],
      ),
    ).toBeNull();
  });

  it('no pregunta en un trámite que no depende de la causal', () => {
    expect(
      causalClarificationFor('¿Cuáles son los requisitos de la licencia?', [
        SALUD,
        EMERGENCIA,
      ]),
    ).toBeNull();
  });

  it('no pregunta cuando la consulta legítima no menciona el proceso', () => {
    // «¿Quién aprueba la norma de auxiliares de educación 2026?» no debe
    // recibir una aclaración de causal aunque la evidencia recuperada mencione
    // reasignaciones por distintos motivos.
    expect(
      causalClarificationFor(
        '¿Quién aprueba la norma de auxiliares de educación 2026?',
        [SALUD, EMERGENCIA],
      ),
    ).toBeNull();
  });

  // Hallazgo del cross-review: lo que la persona escribió manda. Si nombra la
  // norma exacta, la consulta no es general y corresponde responderla con ese
  // documento en lugar de interrumpir el turno con una pregunta.
  it('no pregunta cuando la consulta identifica expresamente una norma', () => {
    expect(
      causalClarificationFor(
        'Según la RM N.° 123-2024-MINEDU, ¿cuáles son los requisitos de la reasignación?',
        [SALUD, EMERGENCIA],
      ),
    ).toBeNull();
    expect(
      causalClarificationFor(
        '¿Qué plazo tiene la reasignación según la RSG N.° 326-2017-MINEDU?',
        [SALUD, EMERGENCIA],
      ),
    ).toBeNull();
    expect(
      causalClarificationFor('¿Qué dice la Ley 29944 sobre la reasignación?', [
        SALUD,
        EMERGENCIA,
      ]),
    ).toBeNull();
  });
});
