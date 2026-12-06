import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const schema = readJson(new URL('./schema.json', import.meta.url));

// Subconjunto de JSON Schema usado en schema.json. Las restricciones nuevas
// deben añadirse aquí antes de incorporarlas al esquema.
function validate(value, rule, location) {
  const known = ['$schema', 'type', 'required', 'additionalProperties', 'properties', 'items', 'maxItems', 'enum', 'pattern', 'minimum'];
  for (const key of Object.keys(rule)) {
    assert.ok(known.includes(key), `${location}: restricción no implementada: ${key}`);
  }
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const allowed = [rule.type].flat();
  assert.ok(allowed.includes(type) || (allowed.includes('integer') && Number.isSafeInteger(value)), `${location}: tipo inválido (${type})`);
  if (rule.minimum !== undefined && type === 'number') assert.ok(value >= rule.minimum, location + ': menor al mínimo');
  if (rule.enum) assert.ok(rule.enum.includes(value), `${location}: valor no permitido`);
  if (rule.pattern && type === 'string') assert.match(value, new RegExp(rule.pattern, 'u'), location);
  if (type === 'array') {
    assert.ok(rule.maxItems === undefined || value.length <= rule.maxItems, `${location}: demasiados elementos`);
    value.forEach((item, index) => validate(item, rule.items, `${location}[${index}]`));
  }
  if (type === 'object') {
    for (const key of rule.required) assert.ok(Object.hasOwn(value, key), `${location}: falta ${key}`);
    for (const [key, item] of Object.entries(value)) {
      assert.ok(Object.hasOwn(rule.properties, key), `${location}: campo desconocido: ${key}`);
      validate(item, rule.properties[key], `${location}.${key}`);
    }
  }
}

const normalizeText = (value) => String(value ?? '').trim().normalize('NFC').toLowerCase();
// El prefijo de proveedor no distingue modelos: "openai/gpt-5" y "gpt-5" son el mismo.
const normalizeModel = (value) => {
  const normalized = normalizeText(value);
  const slash = normalized.lastIndexOf('/');
  return slash === -1 ? normalized : normalized.slice(slash + 1);
};
const lettersAndDigits = (value) => normalizeText(value).normalize('NFD')
  .replace(/[\u0300-\u036f]/gu, '').replace(/[^a-z0-9]+/gu, '');
// Clave de identidad de un revisor: pliega tildes, espacios, guiones y mayúsculas,
// para que "Ana Pérez", "Ana Perez" y "Ana-Perez" sean el mismo firmante.
export const reviewerKey = (value) => lettersAndDigits(value);
const citationPattern = /(?:p(?:á|a)g(?:s|inas?)?\.?|pp?\.|arts?\.?|art[íi]culos?|numeral|num\.)\s*\d+/iu;
const sustentoPattern = /^https?:\/\/\S+$/iu;
const decisions = new Set(['respuesta', 'aclaracion', 'abstencion', 'conversacional']);

export function sourcesComplete(entry) {
  if (!decisions.has(entry.decision_esperada)) return false;
  if (entry.decision_esperada !== 'respuesta') return true;
  return Array.isArray(entry.fuentes_esperadas) && entry.fuentes_esperadas.length > 0 &&
    entry.fuentes_esperadas.every(({ version, pagina }) =>
      typeof version === 'string' && version.trim() !== '' && Number.isSafeInteger(pagina) && pagina >= 1);
}

export function adjudicationComplete(entry) {
  return entry.revisor_1.dictamen === 'aprobado' && entry.revisor_2.dictamen === 'aprobado' &&
    sourcesComplete(entry);
}

export function validateReviews(entry) {
  const reviews = [entry.revisor_1, entry.revisor_2];
  for (const { nombre, fecha, dictamen, evidencia, tipo, modelo, proveedor, sustento, motivo } of reviews) {
    if (dictamen === 'pendiente') {
      assert.ok([nombre, fecha, evidencia, tipo, modelo, proveedor, sustento, motivo].every((value) => value === null),
        `${entry.id}: revisión pendiente sin firma`);
      continue;
    }
    assert.ok(nombre && fecha && evidencia, `${entry.id}: dictamen sin nombre, fecha o evidencia`);
    assert.ok(lettersAndDigits(nombre).length > 0, `${entry.id}: el nombre del revisor no aporta identidad`);
    const date = new Date(fecha);
    assert.ok(Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === fecha, `${entry.id}: fecha inválida`);
    assert.ok(['persona', 'ia'].includes(tipo), `${entry.id}: dictamen sin tipo de revisor`);
    assert.ok(!/^(?:n\/a|na|s\/d|ninguna|no aplica)\.?$/iu.test(normalizeText(evidencia)),
      `${entry.id}: la evidencia no puede ser una abreviatura sin sustento`);
    assert.ok(String(evidencia).trim().length >= 20 && lettersAndDigits(evidencia).length >= 5,
      `${entry.id}: la evidencia no aporta contenido`);
    if (entry.decision_esperada === 'respuesta') {
      assert.match(evidencia, citationPattern, `${entry.id}: la evidencia de una respuesta debe citar página o artículo`);
    }
    if (dictamen === 'rechazado') {
      assert.ok(typeof motivo === 'string' && motivo.trim().length >= 10, `${entry.id}: rechazo sin motivo`);
    }
    if (tipo === 'ia') {
      assert.ok(typeof modelo === 'string' && modelo.trim().length >= 2 && lettersAndDigits(modelo).length >= 2,
        `${entry.id}: revisor IA sin modelo`);
      assert.ok(typeof proveedor === 'string' && proveedor.trim().length >= 2 && lettersAndDigits(proveedor).length >= 2,
        `${entry.id}: revisor IA sin proveedor`);
      assert.notEqual(lettersAndDigits(proveedor), lettersAndDigits(modelo), `${entry.id}: el proveedor no identifica al revisor`);
      assert.ok(lettersAndDigits(nombre).includes(lettersAndDigits(modelo)),
        `${entry.id}: el nombre del revisor IA debe identificar su modelo`);
      assert.ok(Array.isArray(sustento) && sustento.length > 0, `${entry.id}: revisor IA sin sustento`);
      const normalized = new Set();
      for (const url of sustento) {
        assert.match(url, sustentoPattern, `${entry.id}: sustento sin URL válida`);
        const canonical = normalizeText(url).replace(/\/+$/u, '');
        assert.ok(!normalized.has(canonical), `${entry.id}: sustento con URL repetida`);
        normalized.add(canonical);
      }
    }
  }
  const signed = reviews.filter(({ dictamen }) => dictamen !== 'pendiente');
  if (signed.length === 2) {
    const names = signed.map(({ nombre }) => reviewerKey(nombre));
    assert.notEqual(names[0], names[1], `${entry.id}: se requieren dos revisores distintos`);
  }
  if (reviews.every(({ tipo: kind }) => kind === 'ia')) {
    assert.ok(normalizeModel(reviews[0].modelo) !== normalizeModel(reviews[1].modelo),
      `${entry.id}: dos revisiones del mismo modelo no son independientes`);
  }
  if (reviews.every(({ dictamen }) => dictamen === 'aprobado')) {
    assert.ok(sourcesComplete(entry), `${entry.id}: fuente sin versión y página adjudicadas`);
  }
}

export function loadBank(directory = new URL('./cases/', import.meta.url)) {
  const files = readdirSync(directory).filter((file) => file.endsWith('.json')).sort();
  assert.ok(files.length > 0, 'El banco está vacío');
  return files.map((file) => {
    const entry = readJson(new URL(file, directory));
    validate(entry, schema, file);
    validateReviews(entry);
    assert.equal(file, `${entry.id}.json`, `${file}: el nombre debe coincidir con el ID`);
    return entry;
  });
}

const columns = ['caso_id', 'familia', 'decision_esperada', 'revisor_1', 'revisor_2', 'dictamen', 'evidencia', 'notas'];

function parseCsv(text) {
  const source = text.replace(/^\uFEFF/u, '');
  const rows = [];
  const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))([,]|\r?\n|$)/uy;
  let row = [];
  while (field.lastIndex < source.length) {
    const start = field.lastIndex;
    const match = field.exec(source);
    assert.ok(match && field.lastIndex > start, 'ADJUDICACION.csv: sintaxis CSV inválida');
    row.push(match[1] === undefined ? match[2] : match[1].replaceAll('""', '"'));
    if (match[3] !== ',') {
      rows.push(row);
      row = [];
    }
  }
  if (row.length) rows.push([...row, '']);
  return rows;
}

export function validateAdjudication(cases, text) {
  const [header, ...rows] = parseCsv(text);
  assert.deepEqual(header, columns, 'ADJUDICACION.csv: cabecera inválida');
  const expected = new Map(cases.map((entry) => [entry.id, entry]));
  let approved = 0;
  for (const row of rows) {
    assert.equal(row.length, columns.length, 'ADJUDICACION.csv: número de columnas inválido');
    const [id, family, decision, first, second, verdict, evidence] = row.map((value) => value.trim());
    const entry = expected.get(id);
    assert.ok(entry, 'ADJUDICACION.csv: ID desconocido o duplicado: ' + id);
    expected.delete(id);
    assert.equal(family, entry.familia, id + ': familia incoherente');
    assert.equal(decision, entry.decision_esperada, id + ': decisión incoherente');
    const reviews = [entry.revisor_1, entry.revisor_2];
    const recorded = reviews.some(({ dictamen }) => dictamen === 'rechazado') ? 'rechazado'
      : reviews.every(({ dictamen }) => dictamen === 'aprobado') ? 'aprobado' : 'pendiente';
    assert.equal(verdict, recorded, id + ': dictamen CSV distinto del JSON');
    if (verdict !== 'pendiente') assert.ok(evidence, id + ': dictamen sin evidencia');
    assert.deepEqual([first, second], reviews.map(({ nombre }) => nombre?.trim() ?? ''), id + ': firmas CSV distintas del JSON');
    if (verdict === 'aprobado') approved++;
  }
  assert.equal(expected.size, 0, 'ADJUDICACION.csv: faltan filas: ' + [...expected.keys()].join(', '));
  return { filas: rows.length, aprobadas: approved };
}

export function readAdjudication(cases, file = new URL('./ADJUDICACION.csv', import.meta.url)) {
  if (!existsSync(file)) return null;
  return validateAdjudication(cases, readFileSync(file, 'utf8'));
}

const roadmapFamilies = [
  'salarios', 'licencias-medicas', 'cargas-docentes', 'remuneraciones',
  'reasignaciones', 'destacamentos', 'requisitos-docentes', 'evaluacion',
  'racionalizacion', 'reemplazo-director', 'personal-auxiliar',
  'referencias-legales', 'administrativa',
];

export function validateFamilies(cases, coverage = readJson(new URL('./cobertura-familias.json', import.meta.url))) {
  assert.deepEqual(Object.keys(coverage).sort(), [...roadmapFamilies].sort(), 'Taxonomía del roadmap incompleta o inesperada');
  const byId = new Map(cases.map((entry) => [entry.id, entry]));
  const missing = [];
  for (const [topic, { familia_banco: familia, casos }] of Object.entries(coverage)) {
    assert.ok(typeof familia === 'string' && familia.trim(), topic + ': familia del banco inválida');
    assert.ok(Array.isArray(casos) && new Set(casos).size === casos.length, topic + ': IDs inválidos o duplicados');
    if (casos.length === 0) {
      missing.push(topic);
      continue;
    }
    for (const id of casos) {
      const entry = byId.get(id);
      assert.ok(entry, topic + ': caso ausente: ' + id);
      assert.equal(entry.familia, familia, topic + ': caso asignado a otra familia: ' + id);
    }
  }
  assert.equal(missing.length, 0, 'Familias sin cobertura: ' + missing.join(', '));
  return { cubiertas: roadmapFamilies.length, total: roadmapFamilies.length };
}

export function validateThresholdConfig(config = readJson(new URL('./umbrales.json', import.meta.url))) {
  const families = config?.familias;
  assert.ok(families, 'Faltan umbrales por familia');
  assert.deepEqual(Object.keys(families).sort(), [...roadmapFamilies].sort(), 'Umbrales: deben cubrir las 13 familias del roadmap');
  for (const [family, { minimos, delta_maximo: deltas }] of Object.entries(families)) {
    const groups = [
      [minimos, ['fidelidad', 'cita_correcta', 'abstencion', 'estabilidad']],
      [deltas, ['fidelidad', 'cita_correcta', 'completitud', 'abstencion', 'estabilidad', 'coste_usd', 'latencia_ms']],
    ];
    for (const [values, keys] of groups) {
      assert.deepEqual(Object.keys(values ?? {}).sort(), keys.sort(), family + ': indicadores de umbral inválidos');
      for (const [key, value] of Object.entries(values)) {
        const bounded = key !== 'coste_usd' && key !== 'latencia_ms';
        assert.ok(Number.isFinite(value) && value >= 0 && (!bounded || value <= 1), family + '/' + key + ': umbral fuera de rango');
      }
    }
  }
  return families;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cases = loadBank();
  const coverage = validateFamilies(cases);
  console.log("Umbrales válidos: " + Object.keys(validateThresholdConfig()).length + "/13 familias");
  console.log(`Cobertura temática del roadmap: ${coverage.cubiertas}/${coverage.total} familias`);
  console.log(`Banco válido: ${cases.length} casos`);
  const adjudication = readAdjudication(cases);
  if (adjudication) console.log(`Adjudicación CSV: ${adjudication.filas} filas válidas, ${adjudication.aprobadas} con doble aprobación`);
}
