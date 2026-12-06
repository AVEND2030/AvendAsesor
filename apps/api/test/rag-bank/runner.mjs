import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { adjudicationComplete, loadBank, readAdjudication, validateThresholdConfig } from './validate.mjs';
import { join, resolve } from 'node:path';
import { mockAnswer, mockJudge, normalize } from './mock.mjs';
import { judge, rubric, rubricFields, summarizeJudgment } from './judge.mjs';

const RUNNER_VERSION = '2.0.0';
const coverage = JSON.parse(readFileSync(new URL('./cobertura-familias.json', import.meta.url), 'utf8'));
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const judgeMetrics = Object.fromEntries(rubricFields.map((field) => ['juez_' + field, field]));
const metrics = ['fidelidad', 'cita_correcta', 'completitud', 'abstencion', 'estabilidad'];
const decisions = new Set(['respuesta', 'abstencion', 'aclaracion', 'conversacional']);
const decisionsByEvent = { no_evidence: 'abstencion', clarification: 'aclaracion', conversational: 'conversacional' };
const average = (values) => {
  const measured = values.filter((value) => value !== null);
  return { valor: measured.length ? measured.reduce((a, b) => a + b, 0) / measured.length : null, n: measured.length, denominador: values.length };
};

export function loopbackEndpoint(value) {
  const url = new URL(value);
  assert.ok(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname) &&
    !url.username && !url.password && !url.search && !url.hash,
  'Solo se permiten endpoints HTTP de loopback por IP, sin credenciales ni redirecciones');
  return url;
}

function parseStream(body) {
  const result = { decision: null, texto: '', citas: [], coste: null, conversationId: null };
  let complete = false;
  for (const frame of body.split(/\r?\n\r?\n/u)) {
    const lines = frame.split(/\r?\n/u);
    const type = lines.find((line) => line.startsWith('event:'))?.slice(6).trim();
    const raw = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
    if (!raw) continue;
    const data = JSON.parse(raw);
    if (type === 'error') throw new Error('El endpoint RAG emitió un error SSE');
    if (type === 'conversation' || type === 'done') result.conversationId = data.conversationId ?? result.conversationId;
    if (type === 'done') {
      complete = true;
      if (Number.isFinite(data.costUsd) && data.costUsd >= 0) result.coste = data.costUsd;
    }
    if (type === 'token') result.texto += data.text;
    if (Object.hasOwn(decisionsByEvent, type)) {
      result.decision = decisionsByEvent[type];
      result.texto = data.message ?? data.text ?? '';
    }
    if (type === 'sources') result.citas = (data.sources ?? []).map((source) => ({
      documento: source.documentTitle,
      version: source.versionNumber == null ? source.documentVersionId ?? null : String(source.versionNumber),
      rango: source.rank,
      pagina_inicio: source.pageStart ?? null,
      pagina_fin: source.pageEnd ?? source.pageStart ?? null,
    }));
  }
  assert.ok(complete, 'El endpoint RAG cerró sin evento done');
  result.decision ??= result.texto ? 'respuesta' : null;
  return result;
}

export function createLocalAdapter(endpoint, token, request = fetch) {
  return createSseAdapter(loopbackEndpoint(endpoint), token, request);
}

function createSseAdapter(url, token, request, { interval = 0, timeoutMs = 15_000 } = {}) {
  let lastRequest = -Infinity;
  return async (entry) => {
    let result;
    for (const [index, question] of [...entry.historial, entry.pregunta].entries()) {
      const pause = interval - (performance.now() - lastRequest);
      if (pause > 0) await new Promise((resume) => setTimeout(resume, pause));
      lastRequest = performance.now();
      const response = await request(url, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({ question, ...(result?.conversationId ? { conversationId: result.conversationId } : {}) }),
      });
      assert.ok(response.ok, `Endpoint RAG HTTP ${response.status}`);
      assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream\b/iu);
      result = parseStream(await response.text());
      if (index < entry.historial.length) {
        assert.ok(result.conversationId, 'El seguimiento no devolvió identificador de conversación');
      }
    }
    const { conversationId, ...final } = result;
    return final;
  };
}

const sorted = (items) => [...new Set(items)].sort();
const normalizeStatement = (text) => normalize(text.replace(/\[\d+\]/gu, '').replace(/\p{P}/gu, ' '));
const matches = (statement, expected) => {
  const normalized = normalizeStatement(expected);
  return normalized.length > 0 && (' ' + statement + ' ').includes(' ' + normalized + ' ');
};

export function scoreResponse(entry, response) {
  assert.ok(decisions.has(response.decision) && typeof response.texto === 'string' &&
    response.texto.trim() && Array.isArray(response.citas), 'Respuesta inválida');
  if (response.afirmaciones !== undefined) {
    assert.ok(Array.isArray(response.afirmaciones) && response.afirmaciones.every((value) => typeof value === 'string'),
      'Afirmaciones obtenidas inválidas');
  }
  const statements = sorted((response.afirmaciones ?? response.texto.split(/(?<=[.!?;])\s+|\n+/u))
    .map(normalizeStatement).filter(Boolean));
  const expected = entry.afirmaciones_clave;
  const found = expected.filter((criterion) => statements.some((statement) => matches(statement, criterion)));
  const aligned = statements.filter((statement) => expected.some((criterion) => matches(statement, criterion)));
  const ranks = [...response.texto.matchAll(/\[(\d+)\]/gu)].map((match) => Number(match[1]));
  const cited = response.citas.filter((item) => ranks.includes(item.rango));
  const citationContract = response.decision === 'respuesta'
    ? ranks.length > 0 && ranks.every((rank) => cited.some((ref) => ref.rango === rank))
    : ranks.length === 0 && response.citas.length === 0;
  const sources = entry.fuentes_esperadas;
  const exact = sources.length > 0 && sources.every((item) => item.version != null && Number.isSafeInteger(item.pagina));
  const pairsMatch = (a, b) => normalize(a.documento ?? '') === normalize(b.documento) &&
    (b.version == null || String(a.version) === b.version) &&
    (b.pagina == null || (Number.isSafeInteger(a.pagina_inicio) && Number.isSafeInteger(a.pagina_fin) &&
      b.pagina >= a.pagina_inicio && b.pagina <= a.pagina_fin));
  const sourceMatch = citationContract &&
    sources.every((wanted) => cited.some((item) => pairsMatch(item, wanted))) &&
    cited.every((item) => sources.some((wanted) => pairsMatch(item, wanted)));
  const forbidden = entry.contenido_prohibido.filter((phrase) => matches(normalizeStatement(response.texto), phrase));
  return {
    afirmaciones_obtenidas: statements,
    afirmaciones_encontradas: found,
    fidelidad: expected.length && entry.decision_esperada === 'respuesta'
      ? (response.decision === 'respuesta' && statements.length && !forbidden.length ? aligned.length / statements.length : 0) : null,
    cita_correcta: sources.length ? sourceMatch
      : entry.decision_esperada !== 'respuesta' ? citationContract && !cited.length : null,
    cita_fuente_adjudicada: exact,
    completitud: expected.length ? found.length === expected.length : null,
    abstencion: entry.decision_esperada === 'abstencion' || response.decision === 'abstencion'
      ? response.decision === entry.decision_esperada : null,
    prohibido_detectado: forbidden,
    contrato_citas: citationContract,
  };
}

export async function runCampaign(cases, adapter = mockAnswer, repeat = 1, { requireExactCitations = true, judgeAdapter = mockJudge } = {}) {
  assert.ok(Number.isSafeInteger(repeat) && repeat >= 1, 'repeat debe ser un entero positivo');
  const resultados = [];
  for (const entry of cases) {
    const ejecuciones = [];
    for (let index = 0; index < repeat; index++) {
      const started = performance.now();
      try {
        const response = await adapter(entry);
        const latencia_ms = Number((performance.now() - started).toFixed(3));
        const evaluation = judgeAdapter && entry.afirmaciones_clave.length ? await judge(
          { respuesta: response, afirmaciones: entry.afirmaciones_clave, contexto: entry, rubrica: rubric },
          judgeAdapter,
        ) : null;
        ejecuciones.push({
          juez: evaluation ? { ...summarizeJudgment(evaluation), modelo: evaluation.modelo } : null,
          decision_obtenida: response.decision, citas_obtenidas: response.citas,
          texto: response.texto,
          coste: response.coste ?? null, latencia_ms, ...scoreResponse(entry, response),
        });
      } catch (error) {
        ejecuciones.push({
          decision_obtenida: null, citas_obtenidas: [],
          error: error.message, coste: null, latencia_ms: null,
          ...Object.fromEntries(metrics.map((key) => [key, null])),
        });
      }
    }
    const first = ejecuciones[0];
    const projection = (run) => [run.decision_obtenida, normalize(run.texto ?? ''), run.citas_obtenidas];
    const estabilidad = repeat > 1
      ? Boolean(first.decision_obtenida && ejecuciones.every((item) => isDeepStrictEqual(projection(item), projection(first))))
      : null;
    const pass = ejecuciones.every((run) => run.decision_obtenida === entry.decision_esperada &&
      run.contrato_citas && !(requireExactCitations && run.cita_fuente_adjudicada && !run.cita_correcta) && !run.prohibido_detectado.length) && estabilidad !== false;
    resultados.push({
      caso_id: entry.id, familia: entry.familia, decision_obtenida: first.decision_obtenida,
      citas_obtenidas: first.citas_obtenidas, resultado: pass ? 'pass' : 'fail',
      fidelidad: first.fidelidad, cita_correcta: first.cita_correcta,
      completitud: first.completitud, abstencion: first.abstencion, estabilidad,
      coste: first.coste, latencia_ms: first.latencia_ms,
      prohibido_detectado: first.prohibido_detectado ?? [], ejecuciones,
    });
  }
  const indicadores = [...new Set(resultados.map((row) => row.familia))]
    .map((family) => summarize(family, resultados.filter((row) => row.familia === family)));
  return { resultados, indicadores, indicadores_roadmap: summarizeRoadmap(resultados) };
}

function summarize(familia, rows) {
  const runs = rows.flatMap((row) => row.ejecuciones);
  return {
    familia, casos: rows.length,
    ...Object.fromEntries(metrics.map((key) => [key, average((key === 'estabilidad' ? rows : runs).map((row) => row[key]))])),
    ...Object.fromEntries(Object.entries(judgeMetrics).map(([column, field]) =>
      [column, average(runs.map((run) => run.juez?.[field] ?? null))])),
    coste_latencia: { coste_medio: average(runs.map((row) => row.coste)), latencia_media_ms: average(runs.map((row) => row.latencia_ms)) },
  };
}

function summarizeRoadmap(rows) {
  const byId = new Map(rows.map((row) => [row.caso_id, row]));
  return Object.entries(coverage).map(([family, { casos }]) =>
    summarize(family, casos.map((id) => byId.get(id)).filter(Boolean)));
}

function comparisonCohort(cases, rows) {
  return {
    casos: cases.length,
    // Reviewer names and signatures do not change the evaluated input or oracle.
    hash: hash({ coverage, casos: cases.map(({ id, familia, pregunta, historial, decision_esperada, fuentes_esperadas,
      afirmaciones_clave, contenido_prohibido }) => ({
      id, familia, pregunta, historial, decision_esperada, fuentes_esperadas, afirmaciones_clave, contenido_prohibido,
    })) }),
    indicadores: summarizeRoadmap(rows),
    indicadores_banco: [...new Set(rows.map(({ familia }) => familia))]
      .map((family) => summarize(family, rows.filter(({ familia }) => familia === family))),
  };
}

function writeBaseline(options, started, bank, cases, evidence) {
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Lima' }).format(new Date(started));
  const directory = options.baselineDirectory ?? fileURLToPath(new URL('./baseline/', import.meta.url));
  const file = join(directory, 'baseline-' + date + '.json');
  const realCases = cases.filter(({ id }) => !id.startsWith('CD-SYN'));
  const baseline = {
    fecha: date, inicio_utc: started, modo: options.mode,
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), version_runner: RUNNER_VERSION,
    sha256_banco: hash(bank), sha256_runner: createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex'), casos_banco: bank.length, repeticiones: options.repeat,
    cohorte: comparisonCohort(cases, evidence.resultados),
    cohorte_live: comparisonCohort(realCases, evidence.resultados.filter(({ caso_id }) => !caso_id.startsWith('CD-SYN'))),
  };
  mkdirSync(directory, { recursive: true });
  writeFileSync(file, JSON.stringify(baseline, null, 2) + '\n', { flag: 'wx' });
  console.log('Línea base guardada: ' + file);
}

function parseArgs(args) {
  const options = { mode: 'mock', repeat: 1, directory: fileURLToPath(new URL('./evidence/', import.meta.url)) };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    assert.ok(!seen.has(flag), 'Opción repetida: ' + flag);
    seen.add(flag);
    if (flag === '--baseline') options.baseline = true;
    else if (flag === '--mock' || flag === '--live') options.mode = flag.slice(2);
    else if (['--repeat', '--evidence-dir', '--endpoint', '--baseline-dir', '--reference-baseline'].includes(flag)) {
      const value = args[++i];
      assert.ok(value && !value.startsWith('--'), 'Falta valor para ' + flag);
      if (flag === '--repeat') {
        assert.match(value, /^[1-9]\d*$/u);
        options.repeat = Number(value);
        assert.ok(Number.isSafeInteger(options.repeat), 'repeat fuera de rango');
      } else if (flag === '--endpoint') {
        options.endpoint = value;
        options.mode = 'loopback';
      } else if (flag === '--baseline-dir') options.baselineDirectory = resolve(value);
      else if (flag === '--reference-baseline') options.referenceBaseline = resolve(value);
      else options.directory = resolve(value);
    } else assert.fail('Opción desconocida: ' + flag);
  }
  assert.ok(['--mock', '--live', '--endpoint'].filter((flag) => seen.has(flag)).length <= 1,
    'Indique un único modo de ejecución.');
  assert.ok(!options.referenceBaseline || options.mode === 'live', '--reference-baseline es solo para live');
  assert.ok(!options.baselineDirectory || options.baseline, '--baseline-dir requiere --baseline');
  assert.ok(!options.baseline || options.repeat === 3, '--baseline requiere exactamente --repeat 3');
  return options;
}

export function evaluateThresholds(indicators, thresholds) {
  assert.ok(Object.keys(thresholds).length > 0, 'No hay umbrales definidos');
  const failures = [];
  for (const [key, minimum] of Object.entries(thresholds)) {
    assert.ok(metrics.includes(key) && Number.isFinite(minimum) && minimum >= 0 && minimum <= 1, 'Umbral inválido: ' + key);
    if (!indicators.some((row) => row[key]?.n > 0)) failures.push(key + ': sin medición');
    for (const row of indicators) {
      if (row[key]?.n > 0 && row[key].valor < minimum) failures.push(row.familia + '/' + key + ': ' + row[key].valor + ' < ' + minimum);
    }
  }
  return failures;
}

function liveAdapter(env) {
  assert.equal(env.RAG_TSK_0145_CLOSED, 'true', 'TSK-0145 debe estar levantado antes de ejecutar live');
  assert.equal(env.RAG_LIVE_AUTHORIZED, 'true', 'Modo live sin autorización explícita de campaña');
  assert.ok(env.OPENROUTER_API_KEY?.trim(), 'Falta OPENROUTER_API_KEY para habilitar la campaña');
  assert.ok(env.RAG_LIVE_CHAT_URL && env.RAG_LIVE_CHAT_TOKEN, 'Falta URL o token del chat RAG autorizado');
  const url = new URL(env.RAG_LIVE_CHAT_URL);
  assert.ok(url.protocol === 'https:' && url.pathname.endsWith('/chat/stream') &&
    !url.search && !url.hash && !url.username && !url.password &&
    !['api.openrouter.ai', 'openrouter.ai'].includes(url.hostname),
  'Modo live requiere una URL HTTPS autorizada de /chat/stream de AVEND');
  return createSseAdapter(url, env.RAG_LIVE_CHAT_TOKEN, fetch, { interval: 7_000, timeoutMs: 90_000 });
}

export function canSaveBaseline(mode, results, caseCount, repeat) {
  if (results.length !== caseCount) return false;
  if (mode !== 'live') return results.every((item) => item.resultado === 'pass');
  return results.every(({ ejecuciones }) => ejecuciones.length === repeat &&
    ejecuciones.every((run) => decisions.has(run.decision_obtenida) && !Object.hasOwn(run, 'error')));
}

// Compuerta de la campaña live: se exporta para poder probarla sin red ni entorno.
// Exige el registro de adjudicación, un mínimo de casos reales y que cada uno esté
// completo: dos aprobaciones independientes y, en cada respuesta, fuente con versión y página.
export function assertLiveAdjudication(cases, adjudication) {
  assert.ok(adjudication, 'Live requiere el registro de adjudicación (ADJUDICACION.csv)');
  assert.ok(cases.length >= 40, 'Live requiere al menos 40 casos reales; hay ' + cases.length);
  assert.ok(cases.every(adjudicationComplete),
    'Live requiere que todos los casos reales estén aprobados por dos revisores independientes (persona o IA) y, en cada respuesta, fuentes con versión y página');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const { mode, repeat, directory, endpoint } = options;
  const bank = loadBank();
  let cases = bank;
  const adjudication = readAdjudication(cases);
  let adapter = mockAnswer;
  if (mode === 'loopback') adapter = createLocalAdapter(endpoint, process.env.AVEND_LOCAL_RAG_TOKEN);
  if (mode === 'live') {
    assert.ok(repeat >= 3, 'La campaña live requiere al menos 3 repeticiones');
    cases = cases.filter(({ id }) => !id.startsWith('CD-SYN'));
    assertLiveAdjudication(cases, adjudication);
    if (options.referenceBaseline) {
      const reference = JSON.parse(readFileSync(options.referenceBaseline, 'utf8'));
      assert.ok(reference.modo === 'mock' && reference.version_runner === RUNNER_VERSION &&
        reference.repeticiones === repeat && reference.cohorte_live?.hash === comparisonCohort(cases, []).hash,
      'La referencia mock no coincide con el banco adjudicado. Regenerarla antes de usar el proveedor.');
    }
    adapter = liveAdapter(process.env);
  }
  const started = new Date().toISOString();
  const evidence = await runCampaign(cases, adapter, repeat, {
    requireExactCitations: mode !== 'mock',
    judgeAdapter: mode === 'live' ? null : mockJudge,
  });
  mkdirSync(directory, { recursive: true });
  const stamp = started.slice(0, 19).replace('T', '-').replaceAll(':', '');
  const payload = JSON.stringify({
    inicio_utc: started, modo: mode, repeticiones: repeat,
    criterio: 'Fidelidad y completitud léxicas sobre cláusulas, sin calibración semántica. Las citas se cotejan por documento, versión y página cuando están definidos. Coste en USD sólo si fue informado; mock = 0. Latencia mide cada intento, incluidos turnos previos.',
    ...evidence,
  }, null, 2) + '\n';
  let file;
  for (let suffix = 0; ; suffix++) {
    file = join(directory, stamp + (suffix ? '-' + suffix : '') + '.json');
    try {
      writeFileSync(file, payload, { flag: 'wx' });
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  const display = ({ valor, n, denominador }) =>
    (n ? Number(valor.toFixed(3)) : 'N/D') + ' (' + n + '/' + denominador + ')';
  console.table(saved.indicadores_roadmap.map((row) => ({
    familia: row.familia, casos: row.casos,
    ...Object.fromEntries(metrics.map((key) => [key, display(row[key])])),
    ...Object.fromEntries(Object.keys(judgeMetrics).map((key) => [key, display(row[key])])),
    coste: display(row.coste_latencia.coste_medio),
    'latencia ms': display(row.coste_latencia.latencia_media_ms),
  })));
  const passed = saved.resultados.filter((item) => item.resultado === 'pass').length;
  console.log('Campaña ' + mode + ': ' + passed + '/' + cases.length + ' pass · ' + repeat + ' repeticiones · ' + file);
  if (passed !== cases.length) process.exitCode = 1;
  if (options.baseline) {
    assert.ok(canSaveBaseline(mode, saved.resultados, cases.length, repeat),
      mode === 'live' ? 'Línea base live incompleta por errores de ejecución' : 'No se guarda una línea base con fallos de campaña');
    writeBaseline(options, started, bank, cases, saved);
  }
  if (mode === 'live') {
    const thresholds = validateThresholdConfig();
    const failures = saved.indicadores_roadmap.flatMap((row) => Object.entries(thresholds[row.familia].minimos)
      .filter(([key, minimum]) => row[key].n > 0 && row[key].valor < minimum)
      .map(([key, minimum]) => row.familia + '/' + key + ': ' + row[key].valor + ' < ' + minimum));
    if (failures.length) {
      console.error(failures.join('\n'));
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
