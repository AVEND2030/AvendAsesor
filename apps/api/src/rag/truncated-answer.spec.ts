import {
  cleanTruncatedAnswer,
  TRUNCATED_ANSWER_MAX_DISCARDED_CHARS,
} from './truncated-answer';

/**
 * Los dos primeros casos son el texto real de la campaña F1/F2 del 2026-11-30
 * (`docs/rag/CAMPANA_F1F2_20261130/evidencia.json`): uno cortado a media
 * palabra y otro dentro del numeral `11.3.17`.
 */
describe('cleanTruncatedAnswer', () => {
  it('closes a cut inside an administrative reference at the previous citation', () => {
    const cut =
      'Según la norma técnica de reasignación y permuta, las causales son el ' +
      'interés personal y la unidad familiar (numeral 4.1.10). [4]\n\n' +
      'Un detalle que ayuda a distinguirlas en la práctica: en la reasignación y ' +
      'la permuta, una vez comunicado el acto resolutivo, la UGEL de origen remite ' +
      'el legajo personal a la UGEL de destino en un plazo de cinco (5) días ' +
      'hábiles (numeral 11.3.17';

    expect(cleanTruncatedAnswer(cut)).toBe(
      'Según la norma técnica de reasignación y permuta, las causales son el ' +
        'interés personal y la unidad familiar (numeral 4.1.10). [4]',
    );
  });

  it('closes a word cut in the middle and keeps the bullet citation', () => {
    const cut =
      'Destaque: es de carácter temporal, con vigencia por un periodo igual o ' +
      'mayor a treinta (30) días, sin exceder el último día del ejercicio ' +
      'presupuestal (numeral 6.8.1). [1] No implica el traslado del legajo ' +
      'personal del profesor a la IGED de destino, precisamente por ser un desplaz';

    expect(cleanTruncatedAnswer(cut)).toBe(
      'Destaque: es de carácter temporal, con vigencia por un periodo igual o ' +
        'mayor a treinta (30) días, sin exceder el último día del ejercicio ' +
        'presupuestal (numeral 6.8.1). [1]',
    );
  });

  it('accepts a numeral followed by its sentence-ending period', () => {
    expect(
      cleanTruncatedAnswer('Revisa el art. 4.1.18. Además, el plazo'),
    ).toBe('Revisa el art. 4.1.18.');
  });

  it('never drops the rows of a markdown table', () => {
    const cut =
      'Resumen de montos. Aquí está la tabla:\n\n' +
      '| Nivel | Monto |\n| --- | --- |\n| Primaria | S/ 3 300.60 |';

    expect(cleanTruncatedAnswer(cut)).toBe(cut);
  });

  it('leaves the text untouched when the discarded tail is too long', () => {
    const cut = `Cerrado. ${'x'.repeat(TRUNCATED_ANSWER_MAX_DISCARDED_CHARS)}`;

    expect(cleanTruncatedAnswer(cut)).toBe(cut);
  });

  it('does not close on the dot of an administrative abbreviation', () => {
    expect(
      cleanTruncatedAnswer(
        'El plazo para presentar la solicitud es de cinco (5) días hábiles ' +
          'contados desde el día siguiente. Ver art. 5 del reglamento y',
      ),
    ).toBe(
      'El plazo para presentar la solicitud es de cinco (5) días hábiles ' +
        'contados desde el día siguiente.',
    );
    expect(
      cleanTruncatedAnswer('La norma es el D.S. 277-2025-EF y su alcance'),
    ).toBe('La norma es el D.S. 277-2025-EF y su alcance');
  });

  it('keeps a short bulleted answer instead of reducing it to its greeting', () => {
    const cut = 'Hola.\n\n- item uno\n- item dos a med';

    expect(cleanTruncatedAnswer(cut)).toBe(cut);
  });

  it('leaves the text untouched when there is no legitimate closing', () => {
    const cut = 'una respuesta sin ningún cierre de frase al final';

    expect(cleanTruncatedAnswer(cut)).toBe(cut);
  });

  it('never trims a salary answer, whose rows were chosen from the source', () => {
    const cut =
      'La escala vigente para el profesor contratado con jornada de 30 horas, ' +
      'según el nivel educativo, es la siguiente. [1]\n' +
      '- Primaria: S/ 3 300,60\n- Secundaria: S/ 3 300,60\n- Inicial: S/ 3 300';

    expect(cleanTruncatedAnswer(cut, { isSalaryQuestion: true })).toBe(cut);
  });

  it('handles empty and single-character answers', () => {
    expect(cleanTruncatedAnswer('')).toBe('');
    expect(cleanTruncatedAnswer('a')).toBe('a');
    expect(cleanTruncatedAnswer('   ')).toBe('   ');
  });

  it('leaves the text untouched when it already ends in a closing', () => {
    const cut = 'La respuesta está completa.   ';

    expect(cleanTruncatedAnswer(cut)).toBe(cut);
  });

  it('closes at a citation that follows a cut clause', () => {
    expect(cleanTruncatedAnswer('Según la norma [2] y además el plazo')).toBe(
      'Según la norma [2]',
    );
  });

  it('is idempotent', () => {
    const cut =
      'Las causales constan en la norma (numeral 4.1.10). [4]\n\nLa reasignación ' +
      'exige un plazo de cinco (5) días hábiles (numeral 11.3.17';

    const once = cleanTruncatedAnswer(cut);

    expect(cleanTruncatedAnswer(once)).toBe(once);
  });
});
