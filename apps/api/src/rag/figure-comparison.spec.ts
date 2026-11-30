import { requestsFigureComparison } from './figure-comparison';
import { normalizeSpanishText } from './text-normalization';

function compares(question: string): boolean {
  return requestsFigureComparison(normalizeSpanishText(question));
}

describe('requestsFigureComparison', () => {
  it('reconoce la comparación explícita de dos figuras', () => {
    expect(
      compares(
        '¿En qué se diferencian destaque, reasignación y permuta? No sé cuál es temporal.',
      ),
    ).toBe(true);
    expect(compares('¿La reasignación y el destaque son lo mismo?')).toBe(true);
    expect(compares('Destaque vs reasignación: ¿cuál me conviene?')).toBe(true);
    expect(compares('¿En qué difieren el destaque y la reasignación?')).toBe(
      true,
    );
    expect(compares('¿Qué distingue al destaque de la reasignación?')).toBe(
      true,
    );
    expect(
      compares('¿Qué me recomiendas, el destaque o la reasignación?'),
    ).toBe(true);
    expect(compares('Destaque o reasignación, ¿cuál primero?')).toBe(true);
    expect(compares('¿Cuál es temporal, el destaque o la reasignación?')).toBe(
      true,
    );
    expect(
      compares('¿Cuál de los dos es temporal, destaque o reasignación?'),
    ).toBe(true);
    expect(
      compares('Destaque, reasignación y permuta: ¿cuál es temporal?'),
    ).toBe(true);
    expect(compares('¿Cuál es mejor, el destaque o la reasignación?')).toBe(
      true,
    );
    expect(
      compares('Compara el destaque con la reasignación para mi caso.'),
    ).toBe(true);
  });

  it('reconoce las formas verbales que el enrutamiento ya admite', () => {
    expect(
      compares('¿Qué diferencia hay entre destacarme y reasignarme?'),
    ).toBe(true);
    expect(compares('¿Me conviene destacar o reasignarme?')).toBe(true);
  });

  it('no compara figuras cuando la pregunta trata una sola', () => {
    expect(compares('¿Cuáles son los requisitos de la reasignación?')).toBe(
      false,
    );
    expect(
      compares(
        '¿Los requisitos de la reasignación difieren si soy nombrado o contratado?',
      ),
    ).toBe(false);
    expect(
      compares(
        '¿En qué se diferencia la reasignación para nombrados y contratados?',
      ),
    ).toBe(false);
    expect(
      compares(
        'Soy docente distinguido, ¿qué requisitos tengo para reasignarme?',
      ),
    ).toBe(false);
    expect(
      compares('¿Cómo comparo mis requisitos de reasignación según mi UGEL?'),
    ).toBe(false);
    expect(compares('¿Qué plazo fija la norma para la reasignación?')).toBe(
      false,
    );
    // Dos figuras sin señal de comparación es una consulta de plazos, no una
    // comparación: la aclaración de causales sigue correspondiendo.
    expect(
      compares('¿Cuál es el plazo de la reasignación o del destaque?'),
    ).toBe(false);
    expect(compares('¿Cuánto gana un docente?')).toBe(false);
    // Los requisitos de dos figuras sí dependen de la causal, pero la consulta
    // pide compararlos: se responde la comparación (decisión explícita del plan).
    expect(
      compares(
        '¿Los requisitos del destaque difieren de los de la reasignación?',
      ),
    ).toBe(true);
  });
});
