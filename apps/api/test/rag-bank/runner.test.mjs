import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { adjudicationComplete, loadBank, sourcesComplete, validateAdjudication, validateFamilies,
  validateReviews, validateThresholdConfig } from './validate.mjs';
import { assertLiveAdjudication, canSaveBaseline, createLocalAdapter, evaluateThresholds, loopbackEndpoint,
  runCampaign, scoreResponse } from './runner.mjs';
import { mockAnswer } from './mock.mjs';

test('humo del banco: 40–60 casos, negativos y familias', async () => {
  const cases = loadBank();
  assert.ok(cases.length >= 40 && cases.length <= 60);
  assert.ok(cases.filter((entry) => entry.decision_esperada === 'abstencion').length >= 5);
  const { resultados, indicadores } = await runCampaign(cases, mockAnswer, 1, { requireExactCitations: false });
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

test('cita por página y coincidencia léxica sin tildes ni puntuación', async () => {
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
  const wrongPage = { ...answer, citas: [{ ...answer.citas[0], pagina_fin: 6 }] };
  const strict = await runCampaign([entry], async () => wrongPage);
  const mock = await runCampaign([entry], async () => wrongPage, 1, { requireExactCitations: false });
  assert.equal(strict.resultados[0].cita_correcta, false);
  assert.equal(strict.resultados[0].resultado, 'fail');
  assert.equal(mock.resultados[0].cita_correcta, false);
  assert.equal(mock.resultados[0].resultado, 'pass');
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

const respuesta = () => loadBank().find(({ decision_esperada }) => decision_esperada === 'respuesta');

const iaReview = (overrides = {}) => ({
  nombre: 'Claude Sonnet 5',
  fecha: '2026-12-06',
  dictamen: 'aprobado',
  evidencia: 'Norma de remuneraciones, versión 2024, página 12: pasaje que fija la asignación.',
  tipo: 'ia',
  modelo: 'claude-sonnet-5',
  proveedor: 'Anthropic',
  sustento: ['https://www.gob.pe/normas/remuneraciones'],
  motivo: null,
  ...overrides,
});

const iaBackup = (overrides = {}) => ({
  nombre: 'Gemini 2.5 Flash',
  fecha: '2026-12-06',
  dictamen: 'aprobado',
  evidencia: 'Guía oficial de remuneraciones, artículo 4: pasaje equivalente al anterior.',
  tipo: 'ia',
  modelo: 'gemini-2.5-flash',
  proveedor: 'Google',
  sustento: ['https://www.gob.pe/guias/remuneraciones'],
  motivo: null,
  ...overrides,
});

const pendingReview = (overrides = {}) => ({
  nombre: null, fecha: null, dictamen: 'pendiente', evidencia: null,
  tipo: null, modelo: null, proveedor: null, sustento: null, motivo: null, ...overrides,
});

const completeEntry = (overrides = {}) => ({
  ...respuesta(),
  fuentes_esperadas: [{ documento: 'Norma de remuneraciones', version: '2024', pagina: 12 }],
  revisor_1: iaReview(),
  revisor_2: iaBackup(),
  ...overrides,
});

test('adjudicación IA: dos modelos distintos con cita y sustento se aceptan', () => {
  const entry = completeEntry();
  assert.doesNotThrow(() => validateReviews(entry));
  assert.equal(sourcesComplete(entry), true);
  assert.equal(adjudicationComplete(entry), true);
  const mixed = completeEntry({
    revisor_2: iaReview({ nombre: 'Marta Revisora', tipo: 'persona', modelo: null, proveedor: null, sustento: null }),
  });
  assert.doesNotThrow(() => validateReviews(mixed));
  assert.equal(adjudicationComplete(mixed), true);
  const abstention = { ...completeEntry(), decision_esperada: 'abstencion', fuentes_esperadas: [] };
  assert.doesNotThrow(() => validateReviews(abstention));
  assert.equal(adjudicationComplete(abstention), true);
  assert.equal(sourcesComplete({ ...completeEntry(), decision_esperada: 'otra' }), false);
});

test('adjudicación: dos ejecuciones del mismo modelo no son independientes', () => {
  assert.throws(() => validateReviews(completeEntry({
    revisor_2: iaBackup({ nombre: 'Claude Sonnet 5 copia', modelo: 'claude-sonnet-5' }) })), /mismo modelo/);
  assert.throws(() => validateReviews(completeEntry({
    revisor_2: iaBackup({ nombre: 'Anthropic Claude Sonnet 5', modelo: 'anthropic/claude-sonnet-5' }) })), /mismo modelo/);
  assert.throws(() => validateReviews(completeEntry({
    revisor_2: iaBackup({ nombre: 'Revisor CLAUDE-SONNET-5', modelo: '  Claude-Sonnet-5 ' }) })), /mismo modelo/);
});

test('adjudicación: el revisor IA declara modelo, proveedor, nombre y sustento', () => {
  const backup = (patch) => completeEntry({ revisor_2: iaBackup(patch) });
  assert.throws(() => validateReviews(backup({ sustento: [] })), /sin sustento/);
  assert.throws(() => validateReviews(backup({ sustento: null })), /sin sustento/);
  assert.throws(() => validateReviews(backup({ sustento: ['https://'] })), /URL válida/);
  assert.throws(() => validateReviews(backup({
    sustento: ['https://www.gob.pe/x', 'HTTPS://WWW.GOB.PE/x/'] })), /URL repetida/);
  assert.throws(() => validateReviews(backup({ modelo: 'g' })), /sin modelo/);
  assert.throws(() => validateReviews(backup({ modelo: null })), /sin modelo/);
  assert.throws(() => validateReviews(backup({ proveedor: null })), /sin proveedor/);
  assert.throws(() => validateReviews(backup({ proveedor: 'gemini-2.5-flash' })), /proveedor no identifica/);
  assert.throws(() => validateReviews(backup({ nombre: 'Revisor externo' })), /identificar su modelo/);
});

test('adjudicación: sin tipo no se aprueba y la evidencia debe citar', () => {
  const review = (patch) => completeEntry({ revisor_1: iaReview(patch) });
  assert.throws(() => validateReviews(review({ tipo: null })), /sin tipo de revisor/);
  assert.throws(() => validateReviews(review({ evidencia: 'N/A' })), /abreviatura/);
  assert.throws(() => validateReviews(review({ evidencia: '-' })), /no aporta contenido/);
  assert.throws(() => validateReviews(review({ evidencia: '.' })), /no aporta contenido/);
  assert.throws(() => validateReviews(review({ evidencia: '.'.repeat(22) })), /no aporta contenido/);
  assert.throws(() => validateReviews(review({ evidencia: 'revisado contra la norma vigente del sector' })),
    /debe citar página o artículo/);
  const nonAnswer = completeEntry({
    decision_esperada: 'aclaracion',
    fuentes_esperadas: [],
    revisor_1: iaReview({ evidencia: 'revisado contra la norma vigente del sector' }),
  });
  assert.doesNotThrow(() => validateReviews(nonAnswer));
});

test('adjudicación: el rechazo pide motivo y la respuesta aprobada pide versión y página', () => {
  assert.throws(() => validateReviews(completeEntry({
    revisor_2: iaBackup({ dictamen: 'rechazado' }) })), /rechazo sin motivo/);
  assert.throws(() => validateReviews(completeEntry({
    revisor_2: iaBackup({ dictamen: 'rechazado', motivo: '          ' }) })), /rechazo sin motivo/);
  assert.doesNotThrow(() => validateReviews(completeEntry({
    revisor_2: iaBackup({ dictamen: 'rechazado', motivo: 'El corpus no contiene la norma citada' }) })));
  const incomplete = [
    [],
    [{ documento: 'Norma', version: '', pagina: 3 }],
    [{ documento: 'Norma', version: '2024' }],
    [{ documento: 'Norma', version: '2024', pagina: 0 }],
    [{ documento: 'Norma', version: '2024', pagina: 1.5 }],
  ];
  for (const fuentes of incomplete) {
    const entry = completeEntry({ fuentes_esperadas: fuentes });
    assert.throws(() => validateReviews(entry), /fuente sin versión y página/);
    assert.equal(adjudicationComplete(entry), false);
  }
});

test('la compuerta live exige registro, 40 casos y todos completos', () => {
  const complete = completeEntry();
  const cohort = (size, patch = {}) => Array.from({ length: size },
    (_, index) => ({ ...complete, id: 'CD-' + String(index + 1).padStart(3, '0'), ...patch }));
  assert.equal(adjudicationComplete({ ...complete, revisor_2: pendingReview() }), false);
  assert.equal(adjudicationComplete({ ...complete,
    revisor_2: iaBackup({ dictamen: 'rechazado', motivo: 'sin norma en el corpus' }) }), false);
  assert.doesNotThrow(() => assertLiveAdjudication(cohort(40), { filas: 40, aprobadas: 40 }));
  assert.throws(() => assertLiveAdjudication(cohort(39), { filas: 39, aprobadas: 39 }), /al menos 40 casos reales/);
  assert.throws(() => assertLiveAdjudication(cohort(40), null), /registro de adjudicación/);
  const pending = cohort(40).map((entry, index) => index === 7 ? { ...entry, revisor_1: pendingReview() } : entry);
  assert.throws(() => assertLiveAdjudication(pending, { filas: 40, aprobadas: 39 }), /dos revisores independientes/);
});

test('adjudicación: cita de página en sus formas habituales', () => {
  for (const evidencia of [
    'Norma de remuneraciones, versión 2024, pág. 12: pasaje que fija la asignación.',
    'Norma de remuneraciones, versión 2024, págs. 7-8: pasaje que fija la asignación.',
    'Norma de remuneraciones, versión 2024, p. 12: pasaje que fija la asignación.',
    'Norma de remuneraciones, versión 2024, art. 12: pasaje que fija la asignación.',
  ]) {
    assert.doesNotThrow(() => validateReviews(completeEntry({ revisor_1: iaReview({ evidencia }) })), evidencia);
  }
  const corta = 'Ley 29944, art. 65, pag. 12';
  assert.doesNotThrow(() => validateReviews(completeEntry({ revisor_1: iaReview({ evidencia: corta }) })));
});

test('adjudicación: dos revisores con el mismo nombre no son independientes', () => {
  for (const nombre of ['Claude  Sonnet 5', 'claude-sonnet-5', 'CLAUDE SONNET 5']) {
    assert.throws(() => validateReviews(completeEntry({
      revisor_2: iaBackup({ nombre: 'Claude Sonnet 5', modelo: 'claude-sonnet-5', proveedor: 'Anthropic' }),
      revisor_1: iaReview({ nombre }),
    })), /dos revisores distintos/, nombre);
  }
  assert.throws(() => validateReviews(completeEntry({
    revisor_1: iaReview({ nombre: 'Ana Pérez', tipo: 'persona', modelo: null, proveedor: null, sustento: null }),
    revisor_2: iaBackup({ nombre: 'Ana Perez', tipo: 'persona', modelo: null, proveedor: null, sustento: null }),
  })), /dos revisores distintos/);
});

test('adjudicación: un pendiente no puede llevar firma y un modelo vacío no cuenta', () => {
  assert.throws(() => validateReviews(completeEntry({
    revisor_1: pendingReview({ tipo: 'ia' }) })), /revisión pendiente sin firma/);
  assert.throws(() => validateReviews(completeEntry({
    revisor_1: pendingReview({ sustento: ['https://www.gob.pe/x'] }) })), /revisión pendiente sin firma/);
  assert.throws(() => validateReviews(completeEntry({
    revisor_2: iaBackup({ modelo: '--' }) })), /sin modelo/);
  assert.throws(() => validateReviews(completeEntry({
    revisor_2: iaBackup({ proveedor: 'G' }) })), /sin proveedor/);
  assert.throws(() => validateReviews(completeEntry({
    revisor_2: iaBackup({ proveedor: '--' }) })), /sin proveedor/);
  assert.throws(() => validateReviews(completeEntry({
    revisor_1: iaReview({ nombre: '--' }) })), /no aporta identidad/);
});

test('el esquema acepta los campos nuevos y rechaza valores fuera del contrato', () => {
  const directory = mkdtempSync(join(tmpdir(), 'rag-bank-'));
  const base = new URL('./', pathToFileURL(join(directory, 'indice.json')));
  const write = (entry) => writeFileSync(join(directory, entry.id + '.json'), JSON.stringify(entry, null, 2), 'utf8');
  try {
    const complete = completeEntry();
    write(complete);
    const [loaded] = loadBank(base);
    assert.equal(loaded.revisor_1.tipo, 'ia');
    assert.deepEqual(loaded.revisor_1.sustento, complete.revisor_1.sustento);
    write({ ...complete, revisor_1: iaReview({ tipo: 'robot' }) });
    assert.throws(() => loadBank(base), /valor no permitido/);
    write({ ...complete, revisor_1: iaReview({ sustento: 'https://www.gob.pe/x' }) });
    assert.throws(() => loadBank(base), /tipo inválido/);
    write({ ...complete, revisor_1: iaReview({ modelo: 42 }) });
    assert.throws(() => loadBank(base), /tipo inválido/);
    const missing = { ...complete, revisor_1: { ...complete.revisor_1 } };
    delete missing.revisor_1.tipo;
    write(missing);
    assert.throws(() => loadBank(base), /falta tipo/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
