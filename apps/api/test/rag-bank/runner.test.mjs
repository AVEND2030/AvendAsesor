import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { loadBank, validateAdjudication, validateFamilies, validateThresholdConfig } from './validate.mjs';
import { canSaveBaseline, createLocalAdapter, evaluateThresholds, loopbackEndpoint, runCampaign, scoreResponse } from './runner.mjs';
import { mockAnswer } from './mock.mjs';

test('humo del banco: 40–60 casos, negativos y familias', async () => {
  const cases = loadBank();
  assert.ok(cases.length >= 40 && cases.length <= 60);
  assert.ok(cases.filter((entry) => entry.decision_esperada === 'abstencion').length >= 5);
  const { resultados, indicadores } = await runCampaign(cases);
  assert.deepEqual(resultados.map((row) => row.caso_id), cases.map((entry) => entry.id));
  assert.ok(resultados.every((row) => row.resultado === 'pass'));
  assert.equal(resultados.find((row) => row.caso_id === 'CD-SYN03').decision_obtenida, 'abstencion');
  for (const familia of ['remuneraciones', 'licencias', 'ingreso-carrera', 'corpus-legal', 'referencias', 'jornada', 'planillas', 'seguimiento', 'conversacion']) {
    assert.ok(indicadores.some((row) => row.familia === familia));
  }
});

test('humo detecta una respuesta errónea del mock', async () => {
  const entry = loadBank().find((candidate) => candidate.id === 'CD-SYN03');
  const { resultados } = await runCampaign([entry], () => mockAnswer({ id: 'CD-012' }));
  assert.equal(resultados[0].resultado, 'fail');
  assert.equal(resultados[0].abstencion, false);
});

test('SSE local encadena el historial y prohíbe redirecciones', async () => {
  assert.throws(() => loopbackEndpoint('https://example.invalid/chat/stream'), /loopback/);
  const requests = [];
  const adapter = createLocalAdapter('http://127.0.0.1:9090/chat/stream', null, async (_url, request) => {
    requests.push(JSON.parse(request.body));
    assert.equal(request.redirect, 'error');
    return new Response('event: no_evidence\ndata: {"message":"Sin respaldo."}\n\nevent: done\ndata: {"conversationId":"synthetic"}\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  });
  const result = await adapter({ historial: ['Primer turno'], pregunta: 'Último turno' });
  assert.deepEqual(requests, [{ question: 'Primer turno' }, { question: 'Último turno', conversationId: 'synthetic' }]);
  assert.equal(result.decision, 'abstencion');
});

test('tres intentos: un cambio en el segundo rompe estabilidad', async () => {
  const entry = loadBank().find(({ id }) => id === 'CD-SYN03');
  let index = 0;
  const report = await runCampaign([entry], () => mockAnswer({ id: ++index === 2 ? 'CD-012' : entry.id }), 3);
  assert.equal(index, 3);
  assert.equal(report.resultados[0].estabilidad, false);
  assert.equal(report.resultados[0].resultado, 'fail');
  assert.equal(report.indicadores[0].abstencion.valor, 2 / 3);
  assert.equal((await runCampaign([entry])).resultados[0].estabilidad, null);
});

test('compara versión exacta y detecta cláusulas adicionales o faltantes', () => {
  const entry = { decision_esperada: 'respuesta', fuentes_esperadas: [{ documento: 'Norma', version: 'v2' }],
    afirmaciones_clave: ['plazo de cinco días', 'presentación por escrito'], contenido_prohibido: [] };
  const response = { decision: 'respuesta', texto: 'Plazo de cinco días [1].', citas: [{ documento: 'Norma', version: 'v1', rango: 1 }],
    afirmaciones: ['plazo de cinco días', 'vigencia indefinida'] };
  const scored = scoreResponse(entry, response);
  assert.equal(scored.fidelidad, 0.5);
  assert.equal(scored.completitud, false);
  assert.equal(scored.cita_correcta, false);
  assert.equal(scoreResponse(entry, { ...response, citas: [{ ...response.citas[0], version: 'v2' }] }).cita_correcta, true);
});

test('umbrales se evalúan por familia y no aceptan métricas sin medición', () => {
  assert.deepEqual(evaluateThresholds([{ familia: 'jornada', fidelidad: { valor: 0.8, n: 3 } }],
    { fidelidad: 0.8 }), []);
  assert.deepEqual(evaluateThresholds([{ familia: 'jornada', fidelidad: { valor: 0.79, n: 3 }, estabilidad: { valor: null, n: 0 } }],
    { fidelidad: 0.8, estabilidad: 0.9 }), ['jornada/fidelidad: 0.79 < 0.8', 'estabilidad: sin medición']);
});

test('CSV rechaza una fila ausente o un aprobado sin evidencia', () => {
  const header = 'caso_id,familia,decision_esperada,revisor_1,revisor_2,dictamen,evidencia,notas\n';
  const entry = { id: 'CD-001', familia: 'jornada', decision_esperada: 'aclaracion',
    revisor_1: { nombre: 'Revisor A', dictamen: 'aprobado' }, revisor_2: { nombre: 'Revisor B', dictamen: 'aprobado' } };
  assert.throws(() => validateAdjudication([entry], header), /faltan filas/);
  assert.throws(() => validateAdjudication([entry], header + 'CD-001,jornada,aclaracion,Revisor A,Revisor B,aprobado,,"Nota, con coma"\n'),
    /sin evidencia/);
  assert.deepEqual(validateAdjudication([entry], header +
    'CD-001,jornada,aclaracion,Revisor A,Revisor B,aprobado,"Doc, pág. 2","Nota con ""cita"""\n'),
  { filas: 1, aprobadas: 1 });
});

test('cobertura del roadmap detecta familias vacías, IDs ausentes y asignaciones incorrectas', () => {
  const cases = loadBank();
  const table = JSON.parse(readFileSync(new URL('./cobertura-familias.json', import.meta.url), 'utf8'));
  assert.deepEqual(validateFamilies(cases, table), { cubiertas: 13, total: 13 });
  assert.throws(() => validateFamilies(cases, { ...table, evaluacion: { ...table.evaluacion, casos: [] } }),
    /Familias sin cobertura: evaluacion/);
  assert.throws(() => validateFamilies(cases.filter(({ id }) => id !== 'CD-049'), table), /caso ausente: CD-049/);
  assert.throws(() => validateFamilies(cases, { ...table, rehabilitacion: table.evaluacion }),
    /Taxonomía del roadmap/);
  assert.throws(() => validateFamilies(cases, { ...table, evaluacion: { ...table.evaluacion, casos: ['CD-001'] } }),
    /caso asignado a otra familia/);
});

test('cita por página y coincidencia léxica sin tildes ni puntuación', () => {
  const entry = {
    decision_esperada: 'respuesta',
    fuentes_esperadas: [{ documento: 'Norma A', version: 'v2', pagina: 7 }],
    afirmaciones_clave: ['término: diez días hábiles'],
    contenido_prohibido: [],
  };
  const answer = {
    decision: 'respuesta', texto: 'TERMINO, diez dias habiles [1].',
    citas: [{ documento: 'Norma A', version: 'v2', pagina_inicio: 6, pagina_fin: 8, rango: 1 }],
  };
  const score = scoreResponse(entry, answer);
  assert.equal(score.completitud, true);
  assert.equal(score.fidelidad, 1);
  assert.equal(score.cita_correcta, true);
  assert.equal(scoreResponse(entry, { ...answer, citas: [{ ...answer.citas[0], pagina_fin: 6 }] }).cita_correcta, false);
});

test('valida umbrales de las trece familias', () => {
  const families = JSON.parse(readFileSync(new URL('./umbrales.json', import.meta.url), 'utf8'));
  assert.equal(Object.keys(validateThresholdConfig(families)).length, 13);
  const missing = structuredClone(families);
  delete missing.familias.salarios;
  assert.throws(() => validateThresholdConfig(missing), /13 familias/);
  const invalid = structuredClone(families);
  invalid.familias.salarios.minimos.fidelidad = 1.01;
  assert.throws(() => validateThresholdConfig(invalid), /fuera de rango/);
});

test('la línea base live conserva fallos de calidad con tres respuestas evaluables', async () => {
  const entry = loadBank().find(({ id }) => id === 'CD-SYN03');
  const wrong = () => mockAnswer({ id: 'CD-012' });
  const { resultados } = await runCampaign([entry], wrong, 3, { judgeAdapter: null });
  assert.equal(resultados[0].resultado, 'fail');
  assert.equal(canSaveBaseline('live', resultados, 1, 3), true);
  assert.equal(canSaveBaseline('mock', resultados, 1, 3), false);
  assert.equal(canSaveBaseline('loopback', resultados, 1, 3), false);
  assert.equal(canSaveBaseline('live', resultados, 2, 3), false);
  assert.equal(canSaveBaseline('live', resultados, 1, 4), false);

  let attempt = 0;
  const interrupted = await runCampaign([entry], () => {
    if (++attempt === 2) throw new Error('Error técnico simulado');
    return wrong();
  }, 3, { judgeAdapter: null });
  assert.deepEqual(interrupted.resultados[0].ejecuciones.map((run) => run.decision_obtenida),
    ['conversacional', null, 'conversacional']);
  assert.equal(canSaveBaseline('live', interrupted.resultados, 1, 3), false);
});
