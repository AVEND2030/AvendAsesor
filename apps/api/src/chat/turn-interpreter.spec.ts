import {
  needsTurnAntecedent,
  parseTurnInterpretation,
  TurnInterpreter,
} from './turn-interpreter';
import { createAiGatewayClient } from '../config/ai-gateway';
import type { ConfigService } from '@nestjs/config';

jest.mock('../config/ai-gateway', () => ({
  createAiGatewayClient: jest.fn(),
}));

const previous = '¿Cuándo pueden destituir a un director?';
const current = '¿Y a un docente?';
const question = '¿Cuándo pueden destituir a un docente?';
const rewrite = (value: string) =>
  JSON.stringify({ kind: 'follow_up', question: value });

describe('valida la interpretación del turno', () => {
  it('mantiene la consulta previa y sustituye su destinatario', () => {
    expect(
      parseTurnInterpretation(rewrite(question), previous, current),
    ).toEqual({
      kind: 'follow_up',
      question,
    });
  });

  it.each([
    '¿Cuándo pueden destituir a un director y a un docente?',
    '¿Cuándo pueden destituir a un docente en 2027?',
    '¿Cuándo pueden destituir a un docente contratado?',
    '¿Cuándo pueden destituir a un director?',
    '¿Y a un docente?',
  ])(
    'rechaza afirmaciones, condiciones o cargos que la persona no pidió: %s',
    (value) => {
      expect(
        parseTurnInterpretation(rewrite(value), previous, current),
      ).toBeNull();
    },
  );

  it('conserva la negación y los identificadores de la consulta actual', () => {
    const latest = '¿Y si no se aplica la Ley 29944?';
    expect(
      parseTurnInterpretation(
        rewrite(
          '¿Cuándo pueden destituir a un director si se aplica la Ley 29944?',
        ),
        previous,
        latest,
      ),
    ).toBeNull();
    expect(
      parseTurnInterpretation(
        rewrite(
          '¿Cuándo pueden destituir a un director si no se aplica la Ley 29944?',
        ),
        previous,
        latest,
      ),
    ).toMatchObject({ kind: 'follow_up' });
  });

  it('distingue un dato nuevo del sueldo vinculado a otro cargo', () => {
    const salary = '¿Cuánto gana un director de 40 horas en 2025?';
    expect(
      parseTurnInterpretation(
        rewrite('¿Cuánto gana un docente de 40 horas en 2025?'),
        salary,
        current,
      ),
    ).toBeNull();
    expect(
      parseTurnInterpretation(
        rewrite('¿Cuánto gana un docente?'),
        salary,
        current,
      ),
    ).toMatchObject({ kind: 'follow_up' });
  });

  it('no sustituye una petición de fecha por otra dimensión de la consulta', () => {
    expect(
      parseTurnInterpretation(
        rewrite('¿Cómo se tramita la licencia?'),
        '¿Cómo se tramita la licencia?',
        '¿Y cuándo?',
      ),
    ).toBeNull();
  });

  it.each([
    '',
    'prefijo {"kind":"standalone"}',
    '{"kind":"standalone","question":"texto"}',
  ])('rechaza salidas fuera del contrato JSON: %s', (raw) => {
    expect(parseTurnInterpretation(raw, previous, current)).toBeNull();
  });

  it('distingue una frase dependiente de una consulta autónoma fuera del léxico', () => {
    expect(needsTurnAntecedent(current)).toBe(true);
    expect(needsTurnAntecedent('¿Qué piden para el ingreso docente?')).toBe(
      false,
    );
  });
});

describe('contraejemplos de la interpretación contextual', () => {
  it('trata el signo como parte de la cifra', () => {
    expect(
      parseTurnInterpretation(
        rewrite('¿La licencia cuesta -S/ 1 500?'),
        '¿La licencia cuesta S/ 1 200?',
        '¿Y si cuesta S/ 1 500?',
      ),
    ).toBeNull();
  });

  it.each([
    [
      '¿La licencia es con goce si no hay convenio?',
      '¿Y con descanso médico?',
      '¿La licencia es con goce si hay convenio y con descanso médico?',
    ],
    [
      previous,
      '¿Y si el docente no denunció?',
      '¿Cuándo no pueden destituir a un docente si denunció?',
    ],
    [
      '¿Cuándo pueden destituir a un director y a un auxiliar?',
      current,
      '¿Cuándo pueden destituir a un director y a un docente?',
    ],
    [
      previous,
      '¿Y a un subdirector?',
      '¿Cuándo pueden destituir a un director y a un subdirector?',
    ],
  ])(
    'rechaza una negación o destinatario mal atribuido: %s / %s',
    (past, now, result) => {
      expect(parseTurnInterpretation(rewrite(result), past, now)).toBeNull();
    },
  );

  it('mantiene una cifra agrupada como unidad y rechaza el monto reemplazado', () => {
    const prior = '¿La licencia cuesta S/ 1 500?';
    const now = '¿Y si cuesta S/ 1 200?';
    expect(
      parseTurnInterpretation(
        rewrite('¿La licencia cuesta S/ 1 200 500?'),
        prior,
        now,
      ),
    ).toBeNull();
    expect(
      parseTurnInterpretation(
        rewrite('¿La licencia cuesta S/ 1 200 o S/ 1 500?'),
        prior,
        now,
      ),
    ).toBeNull();
    expect(
      parseTurnInterpretation(
        rewrite('¿La licencia cuesta S/ 1 200?'),
        prior,
        now,
      ),
    ).toMatchObject({
      kind: 'follow_up',
    });
  });

  it('diferencia una adición elíptica de una pregunta autónoma con conector', () => {
    expect(needsTurnAntecedent('¿Y por maternidad?')).toBe(true);
    expect(needsTurnAntecedent('¿Además a una profesora?')).toBe(true);
    expect(needsTurnAntecedent('¿Y qué piden para el ingreso docente?')).toBe(
      false,
    );
  });
});

describe('consulta al proveedor sin adjuntar el historial de respuestas', () => {
  const buildClient = jest.mocked(createAiGatewayClient);
  const create = jest.fn();
  const interpreter = new TurnInterpreter({
    get: () => 'configured-model',
  } as unknown as ConfigService);

  beforeEach(() => {
    jest.clearAllMocks();
    buildClient.mockReturnValue({ chat: { completions: { create } } } as never);
  });

  it('envía dos preguntas como datos y utiliza el modelo configurado', async () => {
    create.mockResolvedValue({
      choices: [
        { finish_reason: 'stop', message: { content: rewrite(question) } },
      ],
    });
    await expect(interpreter.interpret(previous, current)).resolves.toEqual({
      kind: 'follow_up',
      question,
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'configured-model',
        messages: [
          expect.objectContaining({ role: 'system' }),
          { role: 'user', content: JSON.stringify({ previous, current }) },
        ],
      }),
      expect.objectContaining({ signal: expect.any(AbortSignal) as unknown }),
    );
  });

  it('se abstiene ante errores y respeta la cancelación', async () => {
    create.mockRejectedValue(new Error('offline'));
    await expect(interpreter.interpret(previous, current)).resolves.toBeNull();
    const abort = new AbortController();
    abort.abort();
    await expect(
      interpreter.interpret(previous, current, abort.signal),
    ).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(create).toHaveBeenCalledTimes(1);
  });
});
