#!/usr/bin/env node
// Respaldo restaurable de AVEND ASESOR: esquema, roles y datos por el pooler, más
// una copia de Storage, en una carpeta fechada, comprimida y verificada.
//
// Motivo: la checklist de operación advierte que hoy no hay respaldos
// restaurables (plan Free de Supabase). Este script produce un artefacto que sí
// se puede restaurar y lo demuestra sin depender de la memoria de nadie.
//
//   node scripts/backup-supabase.mjs --db-url postgresql://... --label local
//   node scripts/backup-supabase.mjs --linked --confirm-production-backup
//   node scripts/backup-supabase.mjs --verify <carpeta>
//   node scripts/backup-supabase.mjs --restore-check <carpeta> --container <nombre>
//
// Reglas que el script respeta siempre:
// - Nunca imprime la contraseña ni la clave de servicio: solo el host, el puerto
//   y el nombre de la base.
// - Nunca escribe en la base de origen: solo lee (pg_dump y consultas de conteo).
// - Nunca crea una copia de producción sin `--confirm-production-backup`.
// - La salida va fuera del repositorio por defecto: un respaldo no se versiona.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';

// Proyecto productivo autorizado: `--linked` se niega a trabajar con otro.
const PRODUCTION_PROJECT_REF = 'blxrdotroysitfyehmqw';
const POSTGRES_DOCKER_IMAGE = 'public.ecr.aws/supabase/postgres:17.6.1.155';
const STORAGE_BUCKETS = [
  'normative-documents',
  'consultation-case-attachments',
];
const SCRATCH_PREFIX = 'restore_check_';
// Errores que solo aparecen al restaurar en una base desnuda (no Supabase):
// las tablas de Auth y la publicación de Realtime las crea la plataforma.
const EXPECTED_BARE_DB_ERRORS = [
  /relation "auth\.users" does not exist/u,
  /publication "supabase_realtime" does not exist/u,
];
const PRELUDE_SQL = `create schema if not exists extensions;
create schema if not exists auth;
create schema if not exists storage;
create schema if not exists vault;
create schema if not exists graphql;
create schema if not exists graphql_public;
do $roles$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticator') then create role authenticator nologin; end if;
end $roles$;
create or replace function auth.uid() returns uuid language sql stable as $fn$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$fn$;
create or replace function auth.role() returns text language sql stable as $fn$
  select nullif(current_setting('request.jwt.claim.role', true), '');
$fn$;
create or replace function auth.jwt() returns jsonb language sql stable as $fn$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb;
$fn$;
`;

function failure(message) {
  throw new Error(`[backup-supabase] ${message}`);
}

function optionValue(name) {
  const inline = process.argv.find((argument) =>
    argument.startsWith(`${name}=`),
  );
  if (inline) return inline.slice(name.length + 1);
  const position = process.argv.indexOf(name);
  if (position < 0) return undefined;
  const value = process.argv[position + 1];
  return value && !value.startsWith('--') ? value : undefined;
}

function flag(name) {
  return process.argv.includes(name);
}

function timestamp() {
  return new Date().toISOString().replaceAll(/[:.]/gu, '-');
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * Descompone la cadena de conexión. Devuelve también usuario y contraseña
 * (decodificados) porque psql los necesita; `describeTarget` es la versión
 * segura que se puede escribir en un manifiesto o en un mensaje.
 */
function parseConnection(dbUrl) {
  let url;
  try {
    url = new URL(dbUrl);
  } catch {
    failure('La cadena de conexión no tiene el formato esperado.');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    failure(
      'La cadena de conexión debe empezar por postgres:// o postgresql://.',
    );
  }
  const database =
    decodeURIComponent(url.pathname.replace(/^\//u, '')) || 'postgres';
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : 5432,
    database,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    projectRef: /^db\.([a-z0-9]+)\.supabase\.co$/u.test(url.hostname)
      ? /^db\.([a-z0-9]+)\.supabase\.co$/u.exec(url.hostname)[1]
      : null,
  };
}

/**
 * Describe la conexión sin exponer credenciales. La contraseña y el usuario se
 * descartan aquí, antes de cualquier mensaje o archivo de manifiesto.
 */
function describeTarget(dbUrl) {
  const { host, port, database, projectRef } = parseConnection(dbUrl);
  return { host, port, database, projectRef };
}

/**
 * Host que el contenedor de Docker puede alcanzar. En Windows y macOS el
 * loopback del anfitrión se publica como `host.docker.internal`; sin este
 * reemplazo, un conteo contra una base local fallaría con «connection refused»
 * y el error se confundiría con un problema del respaldo.
 */
function containerReachableHost(host) {
  return host === '127.0.0.1' || host === 'localhost'
    ? 'host.docker.internal'
    : host;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    ...options,
  });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function runSupabaseCli(args, label) {
  const isWindows = process.platform === 'win32';
  const command = isWindows ? process.env.ComSpec || 'cmd.exe' : 'supabase';
  const commandArguments = isWindows
    ? ['/d', '/c', 'supabase.cmd', ...args]
    : args;
  const result = run(command, commandArguments, {
    cwd: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  });
  if (!result.ok) {
    const detail = `${result.stderr}${result.stdout}`
      .replaceAll(/\s+/gu, ' ')
      .trim()
      .slice(0, 400);
    failure(`${label}${detail ? `: ${detail}` : '.'}`);
  }
  return result.stdout;
}

/**
 * Cuenta filas por tabla del esquema `public` con psql dentro del contenedor de
 * Postgres del proyecto de Supabase. Es la única consulta que se hace contra la
 * base de origen: `select count(*)`, sin escrituras.
 */
function readRowCounts(dbUrl) {
  const target = parseConnection(dbUrl);
  const isLoopback = ['127.0.0.1', 'localhost', '::1'].includes(target.host);
  // `prefer` negocia SSL y cae a texto plano cuando el servidor no lo ofrece:
  // Supabase remoto lo exige y el Postgres local del CLI no lo soporta.
  const sslmode = isLoopback ? 'prefer' : 'require';
  const connection = `host=${containerReachableHost(target.host)} port=${target.port} dbname=${target.database} user=${target.user} sslmode=${sslmode}`;
  const psql = (query) =>
    run('docker', [
      'run',
      '--rm',
      '-e',
      `PGPASSWORD=${target.password}`,
      POSTGRES_DOCKER_IMAGE,
      'psql',
      connection,
      '-tAc',
      query,
    ]);
  const listQuery =
    "select string_agg(format('select %L as tabla, count(*)::bigint as filas from public.%I', tablename, tablename), ' union all ') from pg_tables where schemaname = 'public'";
  const list = psql(listQuery);
  if (!list.ok) {
    return { available: false, rows: null, reason: firstLine(list.stderr) };
  }
  const union = list.stdout.trim().replace(/\s+$/u, '');
  if (!union) return { available: true, rows: {}, reason: null };
  const counts = psql(`select tabla, filas from (${union}) t order by 1`);
  if (!counts.ok) {
    return { available: false, rows: null, reason: firstLine(counts.stderr) };
  }
  const rows = {};
  for (const line of counts.stdout.split(/\r?\n/u)) {
    const [table, value] = line.split('|');
    if (!table) continue;
    rows[table.trim()] = Number(value);
  }
  return { available: true, rows, reason: null };
}

function firstLine(text) {
  return (
    text
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ''
  ).slice(0, 200);
}

function dumpToFile(dbUrl, extraArgs, file, label) {
  runSupabaseCli(
    [
      'db',
      'dump',
      '--db-url',
      dbUrl,
      ...extraArgs,
      '--file',
      file,
      '--log-level',
      'error',
    ],
    label,
  );
  if (!existsSync(file) || statSync(file).size === 0) {
    failure(`${label}: el archivo quedó vacío.`);
  }
  return readFileSync(file);
}

/** Cabeceras `COPY "esquema"."tabla"` presentes en un volcado de datos. */
export function copyTables(dataSql) {
  const tables = new Set();
  for (const line of dataSql.split(/\r?\n/u)) {
    const match = /^COPY "(?<schema>[^"]+)"\."(?<table>[^"]+)"/u.exec(line);
    if (match?.groups)
      tables.add(`${match.groups.schema}.${match.groups.table}`);
  }
  return tables;
}

/**
 * Cuenta las filas de cada bloque `COPY "public"."tabla"` del propio volcado.
 * Es el respaldo cuando no se puede consultar la base viva (por ejemplo con
 * `--linked`): sin conteos, `--restore-check` no tendría con qué contrastar la
 * restauración y un respaldo no verificado no sirve.
 */
export function countCopyRows(dataSql) {
  const rows = {};
  const header = /^COPY "(?<schema>[^"]+)"\."(?<table>[^"]+)"/u;
  let current = null;
  let total = 0;
  for (const line of dataSql.split(/\r?\n/u)) {
    const match = header.exec(line);
    if (match?.groups) {
      if (current) rows[current] = total;
      current = match.groups.schema === 'public' ? match.groups.table : null;
      total = 0;
      continue;
    }
    if (current === null) continue;
    if (line === '\\.') {
      rows[current] = total;
      current = null;
      continue;
    }
    total += 1;
  }
  if (current) rows[current] = total;
  return rows;
}

/** Extrae de un volcado de datos solo los bloques `COPY` del esquema pedido. */
export function extractSchemaData(dataSql, schema) {
  const output = [];
  let inside = false;
  for (const line of dataSql.split(/\r?\n/u)) {
    if (line.startsWith(`COPY "${schema}".`)) {
      inside = true;
      output.push(line);
      continue;
    }
    if (!inside) continue;
    output.push(line);
    if (line === '\\.') inside = false;
  }
  return `${output.join('\n')}\n`;
}

/**
 * Verificación estructural de un artefacto: comprueba los anclajes que, si
 * faltaran, harían que el respaldo no se pueda restaurar. Devuelve la lista de
 * problemas; vacía significa artefacto consistente.
 */
export function verifyArtifact({ manifest, schemaSql, dataSql, rolesSql }) {
  const problems = [];
  const add = (message) => problems.push(message);

  if (!/CREATE EXTENSION IF NOT EXISTS "vector"/u.test(schemaSql)) {
    add('el esquema no declara la extensión vector (pgvector).');
  }
  if (!/ENABLE ROW LEVEL SECURITY/u.test(schemaSql)) {
    add('el esquema no habilita RLS en ninguna tabla.');
  }
  const schemaTables = (schemaSql.match(/^CREATE TABLE /gmu) ?? []).length;
  if (schemaTables === 0) add('el esquema no contiene tablas.');
  if (
    typeof manifest.counts?.publicTables === 'number' &&
    manifest.counts.publicTables > 0 &&
    schemaTables < manifest.counts.publicTables
  ) {
    add(
      `el esquema trae ${schemaTables} tablas y la base tenía ${manifest.counts.publicTables}.`,
    );
  }

  if (!/^\\.$/mu.test(dataSql)) add('los datos no contienen bloques COPY.');
  const dumpedTables = copyTables(dataSql);
  if (!dumpedTables.has('auth.users')) {
    add('los datos no incluyen auth.users (se perderían los usuarios).');
  }
  if (!/session_replication_role/u.test(dataSql)) {
    add('los datos no desactivan los triggers (session_replication_role).');
  }
  if (manifest.counts?.rows) {
    for (const [table, expected] of Object.entries(manifest.counts.rows)) {
      if (expected <= 0) continue;
      if (!dumpedTables.has(`public.${table}`)) {
        add(`falta el bloque COPY de public.${table} (${expected} filas).`);
      }
    }
  }

  if (!/ALTER ROLE "anon"/u.test(rolesSql)) {
    add('los roles no ajustan anon (faltarían los límites de sesión).');
  }
  return problems;
}

/**
 * Comprueba el manifiesto contra los archivos: tamaños, hashes y descompresión.
 * Un respaldo que no se puede descomprimir no es un respaldo.
 */
export function verifyManifest(backupDirectory) {
  const manifestPath = join(backupDirectory, 'MANIFIESTO.json');
  if (!existsSync(manifestPath)) {
    failure(`No hay MANIFIESTO.json en ${backupDirectory}.`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const problems = [];
  const contents = {};
  for (const file of manifest.files) {
    const path = join(backupDirectory, file.name);
    if (!existsSync(path)) {
      problems.push(`falta el archivo ${file.name}.`);
      continue;
    }
    const raw = readFileSync(path);
    if (statSync(path).size !== file.bytes) {
      problems.push(`${file.name}: el tamaño no coincide con el manifiesto.`);
    }
    if (sha256(raw) !== file.sha256) {
      problems.push(`${file.name}: el sha256 no coincide con el manifiesto.`);
    }
    try {
      contents[file.name] = gunzipSync(raw).toString('utf8');
    } catch {
      problems.push(`${file.name}: no se puede descomprimir.`);
    }
  }
  const schemaSql = contents['schema.sql.gz'] ?? '';
  const dataSql = contents['data.sql.gz'] ?? '';
  const rolesSql = contents['roles.sql.gz'] ?? '';
  problems.push(...verifyArtifact({ manifest, schemaSql, dataSql, rolesSql }));
  const storageObjects = Array.isArray(manifest.storage)
    ? manifest.storage.reduce((total, bucket) => total + bucket.objects, 0)
    : 0;
  return { manifest, problems, schemaSql, dataSql, rolesSql, storageObjects };
}

async function backupStorage(directory, enabled) {
  if (!enabled) return null;
  // Nombres antiguos (`supabase status -o env` con el CLI 2.x) y nuevos (3.x:
  // `API_URL` y `SECRET_KEY`) para que el mismo script sirva con ambos.
  const url = process.env.SUPABASE_URL ?? process.env.API_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? process.env.SECRET_KEY;
  if (!url || !key) {
    console.log(
      'AVISO Storage: sin SUPABASE_URL/API_URL y SUPABASE_SERVICE_ROLE_KEY/SECRET_KEY en el entorno; se omite la copia de Storage.',
    );
    return null;
  }
  const client = createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const buckets = [];
  for (const bucket of STORAGE_BUCKETS) {
    const objects = [];
    const pending = [''];
    while (pending.length) {
      const prefix = pending.shift();
      let offset = 0;
      for (;;) {
        const { data, error } = await client.storage.from(bucket).list(prefix, {
          limit: 100,
          offset,
          sortBy: { column: 'name', order: 'asc' },
        });
        if (error) failure(`No se pudo listar Storage (${bucket}).`);
        if (!data?.length) break;
        for (const item of data) {
          if (!item?.name) continue;
          const path = prefix ? `${prefix}/${item.name}` : item.name;
          if (item.id || item.metadata) objects.push(path);
          else pending.push(path);
        }
        if (data.length < 100) break;
        offset += data.length;
      }
    }
    let bytes = 0;
    for (const path of objects) {
      const { data, error } = await client.storage.from(bucket).download(path);
      if (error || !data) {
        failure(`No se pudo descargar ${bucket}/${path}.`);
      }
      const buffer = Buffer.from(await data.arrayBuffer());
      const target = resolve(directory, 'storage', bucket, ...path.split('/'));
      if (!target.startsWith(`${resolve(directory)}${sep}`)) {
        failure('Una ruta de Storage escapó del directorio del respaldo.');
      }
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, buffer);
      bytes += buffer.byteLength;
    }
    buckets.push({ bucket, objects: objects.length, bytes });
  }
  return buckets;
}

/**
 * `--linked` usa el proyecto al que el CLI está enlazado. Antes de copiar nada,
 * se comprueba que ese proyecto es el productivo autorizado: un enlace cambiado
 * por error no debe producir un respaldo de otro proyecto etiquetado como AVEND.
 */
function assertAuthorizedProductionProjectRef() {
  const refPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    'supabase',
    '.temp',
    'project-ref',
  );
  if (!existsSync(refPath)) {
    failure(
      `No hay enlace de proyecto (${refPath}). Ejecuta «supabase link» o usa --db-url.`,
    );
  }
  const ref = readFileSync(refPath, 'utf8').trim();
  if (ref !== PRODUCTION_PROJECT_REF) {
    failure(
      `El proyecto enlazado (${ref}) no es el productivo autorizado (${PRODUCTION_PROJECT_REF}).`,
    );
  }
}

async function createBackup() {
  const dbUrl = optionValue('--db-url');
  const linked = flag('--linked');
  if (!dbUrl && !linked) {
    failure('Indica --db-url <cadena> o --linked.');
  }
  if (linked && !flag('--confirm-production-backup')) {
    failure(
      'Falta --confirm-production-backup: no se copia producción por accidente.',
    );
  }
  if (linked) assertAuthorizedProductionProjectRef();
  const target = dbUrl ? describeTarget(dbUrl) : null;
  const label = optionValue('--label') ?? (linked ? 'produccion' : 'local');
  const stamp = timestamp();
  const outputRoot =
    optionValue('--out') ??
    resolve(
      process.env.LOCALAPPDATA ?? process.env.HOME ?? '.',
      '..',
      'AvendAsesor-backups',
    );
  const directory = resolve(outputRoot, `avend-backup-${stamp}-${label}`);
  mkdirSync(directory, { recursive: true });

  const counts = dbUrl
    ? readRowCounts(dbUrl)
    : { available: false, rows: null };
  if (!counts.available) {
    console.log(
      `AVISO conteo: no se pudo leer la base viva (${counts.reason ?? 'sin detalle'}); el manifiesto no contrastará filas.`,
    );
  }

  const files = [];
  const dumps = {};
  for (const [name, args, description] of [
    ['schema.sql', ['--keep-comments'], 'esquema'],
    ['data.sql', ['--data-only', '--use-copy'], 'datos'],
    ['roles.sql', ['--role-only'], 'roles'],
  ]) {
    const rawPath = join(directory, name);
    const raw = dbUrl
      ? dumpToFile(dbUrl, args, rawPath, `No se pudo volcar el ${description}`)
      : dumpToFileLinked(args, rawPath, `No se pudo volcar el ${description}`);
    dumps[name] = raw.toString('utf8');
    const compressed = gzipSync(raw, { level: 9 });
    const gzName = `${name}.gz`;
    writeFileSync(join(directory, gzName), compressed);
    rmSync(rawPath, { force: true });
    files.push({
      name: gzName,
      description,
      bytes: compressed.byteLength,
      sha256: sha256(compressed),
      uncompressedBytes: raw.byteLength,
      uncompressedSha256: sha256(raw),
    });
  }

  // Los conteos de la base viva son el patrón de oro; si no se pueden leer (por
  // ejemplo con --linked), se derivan del propio volcado para no perder la
  // posibilidad de contrastar la restauración.
  let countedRows = counts.rows;
  let countsSource = countedRows ? 'live' : null;
  if (!countedRows) {
    countedRows = countCopyRows(dumps['data.sql']);
    countsSource = Object.keys(countedRows).length ? 'dump' : null;
    if (countsSource === 'dump') {
      console.log(
        'AVISO conteo: se derivan las filas del volcado; contrastan la restauración, no la base viva.',
      );
    }
  }

  const manifest = {
    createdAt: new Date().toISOString(),
    label,
    target: target ?? { host: 'linked', port: null, database: null },
    tool: {
      node: process.version,
      supabaseCli: supabaseVersion(),
    },
    files,
    counts: {
      source: countsSource,
      publicTables: countedRows ? Object.keys(countedRows).length : null,
      rows: countedRows,
    },
    storage: await backupStorage(directory, !flag('--no-storage')),
    productionConfirmed: flag('--confirm-production-backup'),
  };
  writeFileSync(
    join(directory, 'MANIFIESTO.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );

  const result = verifyManifest(directory);
  writeFileSync(
    join(directory, 'VERIFICACION.txt'),
    [
      `Respaldo: ${directory}`,
      `Creado: ${manifest.createdAt}`,
      `Origen: ${manifest.target.host}${manifest.target.port ? `:${manifest.target.port}` : ''}/${manifest.target.database ?? ''}`,
      `Tablas public: ${manifest.counts.publicTables ?? 'no contrastado'}`,
      `Objetos de Storage: ${result.storageObjects}`,
      `Verificación: ${result.problems.length === 0 ? 'OK' : 'CON PROBLEMAS'}`,
      ...result.problems.map((problem) => ` - ${problem}`),
      '',
    ].join('\n'),
  );
  return { directory, manifest, problems: result.problems };
}

function dumpToFileLinked(args, file, label) {
  runSupabaseCli(
    ['db', 'dump', '--linked', ...args, '--file', file, '--log-level', 'error'],
    label,
  );
  if (!existsSync(file) || statSync(file).size === 0) {
    failure(`${label}: el archivo quedó vacío.`);
  }
  return readFileSync(file);
}

function supabaseVersion() {
  const result = runSupabaseCli(
    ['--version'],
    'No se pudo leer la versión del CLI de Supabase',
  );
  return (
    result
      .trim()
      .replace(/^supabase/u, '')
      .trim() || 'desconocida'
  );
}

/**
 * Restauración de prueba en una base desechable del MISMO servidor local. Es la
 * única prueba que demuestra que el respaldo sirve: compara, tabla por tabla,
 * las filas restauradas con las que declaraba el manifiesto y borra la base al
 * terminar. Se niega a ejecutarse contra un servidor remoto.
 */
function restoreCheck() {
  const targetDirectory = optionValue('--restore-check');
  if (!targetDirectory) {
    failure('--restore-check necesita la carpeta del respaldo.');
  }
  const directory = resolve(targetDirectory);
  const container = optionValue('--container');
  if (!container) {
    failure(
      '--restore-check necesita --container <nombre del contenedor local>.',
    );
  }
  const verified = verifyManifest(directory);
  if (verified.problems.length) {
    failure(
      `El artefacto no pasa la verificación: ${verified.problems.join(' ')}`,
    );
  }
  const expectedRows = verified.manifest.counts?.rows;
  if (!expectedRows || !Object.keys(expectedRows).length) {
    failure(
      'El manifiesto no trae conteos de filas: sin ellos la restauración no se puede contrastar.',
    );
  }
  const scratch = `${SCRATCH_PREFIX}${timestamp().replaceAll('-', '_')}`;
  const psql = (database, args) =>
    run('docker', [
      'exec',
      container,
      'psql',
      '-U',
      'postgres',
      '-d',
      database,
      ...args,
    ]);
  try {
    if (!psql('postgres', ['-c', 'select 1']).ok) {
      failure(`No se pudo entrar al contenedor ${container}.`);
    }
    if (!psql('postgres', ['-c', `create database "${scratch}"`]).ok) {
      failure('No se pudo crear la base desechable.');
    }
    const preludePath = join(directory, 'prelude.sql');
    writeFileSync(preludePath, PRELUDE_SQL);
    copyIntoContainer(container, preludePath, '/tmp/avend-prelude.sql');
    // El esquema se copia ya descomprimido: `psql -f` no lee gzip y el error se
    // confundiría con un respaldo roto.
    const schemaPath = join(directory, 'schema.sql');
    writeFileSync(schemaPath, verified.schemaSql);
    copyIntoContainer(container, schemaPath, '/tmp/avend-schema.sql');
    const publicData = extractSchemaData(verified.dataSql, 'public');
    const publicDataPath = join(directory, 'public-data.sql');
    writeFileSync(publicDataPath, publicData);
    copyIntoContainer(container, publicDataPath, '/tmp/avend-public-data.sql');
    psql(scratch, ['-v', 'ON_ERROR_STOP=1', '-f', '/tmp/avend-prelude.sql']);

    const schemaRun = psql(scratch, ['-f', '/tmp/avend-schema.sql']);
    const unexpected = `${schemaRun.stderr}`
      .split(/\r?\n/u)
      .filter((line) => /ERROR/u.test(line))
      .filter(
        (line) =>
          !EXPECTED_BARE_DB_ERRORS.some((pattern) => pattern.test(line)),
      );
    if (unexpected.length) {
      failure(
        `El esquema no se restauró: ${unexpected.slice(0, 3).join(' | ')}`,
      );
    }
    const dataRun = psql(scratch, [
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      '/tmp/avend-public-data.sql',
    ]);
    if (!dataRun.ok) {
      failure(`Los datos no se restauraron: ${firstLine(dataRun.stderr)}`);
    }
    const mismatches = [];
    for (const [table, expected] of Object.entries(expectedRows)) {
      const read = psql(scratch, [
        '-tAc',
        `select count(*) from public."${table}"`,
      ]);
      const restored = Number(read.stdout.trim());
      if (!read.ok) {
        mismatches.push(`${table}: no existe en la restauración.`);
      } else if (restored !== expected) {
        mismatches.push(
          `${table}: ${restored} filas restauradas de ${expected}.`,
        );
      }
    }
    if (mismatches.length) {
      failure(
        `La restauración no coincide: ${mismatches.slice(0, 5).join(' | ')}`,
      );
    }
    console.log(
      `Restauración de prueba OK: ${Object.keys(expectedRows).length} tablas contrastadas en ${container}/${scratch}.`,
    );
    return { directory, scratch, tables: Object.keys(expectedRows).length };
  } finally {
    psql('postgres', [
      '-c',
      `drop database if exists "${scratch}" with (force)`,
    ]);
    rmSync(join(directory, 'prelude.sql'), { force: true });
    rmSync(join(directory, 'public-data.sql'), { force: true });
    rmSync(join(directory, 'schema.sql'), { force: true });
  }
}

function copyIntoContainer(container, sourcePath, targetPath) {
  const result = run('docker', [
    'cp',
    sourcePath,
    `${container}:${targetPath}`,
  ]);
  if (!result.ok) failure(`No se pudo copiar ${sourcePath} al contenedor.`);
}

async function main() {
  if (flag('--verify')) {
    const directory = resolve(optionValue('--verify') ?? '.');
    const result = verifyManifest(directory);
    console.log(
      JSON.stringify(
        {
          directory,
          files: readdirSync(directory).filter((name) => name.endsWith('.gz')),
          tables: Object.keys(result.manifest.counts?.rows ?? {}).length,
          problems: result.problems,
        },
        null,
        2,
      ),
    );
    if (result.problems.length) process.exitCode = 1;
    return;
  }
  if (flag('--restore-check')) {
    const result = restoreCheck();
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (flag('--self-test')) {
    runSelfTest();
    return;
  }
  const result = await createBackup();
  console.log(
    JSON.stringify(
      {
        directory: relative(process.cwd(), result.directory) || '.',
        files: result.manifest.files.map((file) => ({
          name: file.name,
          bytes: file.bytes,
        })),
        storage: result.manifest.storage,
        tables: result.manifest.counts.publicTables,
        problems: result.problems,
      },
      null,
      2,
    ),
  );
  if (result.problems.length) process.exitCode = 1;
}

/**
 * Prueba de que la verificación no es decorativa: construye un artefacto
 * sintético, comprueba que pasa, y después lo sabotea de tres formas distintas.
 * Cada sabotaje debe ser detectado o el script se declara no confiable.
 */
function runSelfTest() {
  const root = resolve(
    process.env.TEMP ?? process.env.TMPDIR ?? '.',
    `avend-backup-selftest-${timestamp()}`,
  );
  mkdirSync(root, { recursive: true });
  const schema = [
    'CREATE EXTENSION IF NOT EXISTS "vector" WITH SCHEMA "extensions";',
    'CREATE TABLE public.a (id uuid primary key);',
    'ALTER TABLE public.a ENABLE ROW LEVEL SECURITY;',
  ].join('\n');
  const data = [
    'SET session_replication_role = replica;',
    'COPY "auth"."users" ("id") FROM stdin;',
    '00000000-0000-0000-0000-000000000001',
    '\\.',
    'COPY "public"."a" ("id") FROM stdin;',
    '00000000-0000-0000-0000-000000000002',
    '\\.',
  ].join('\n');
  const roles = 'ALTER ROLE "anon" SET "statement_timeout" TO \'3s\';';
  const manifest = {
    files: [],
    counts: { publicTables: 1, rows: { a: 1 } },
  };
  for (const [name, content] of [
    ['schema.sql.gz', schema],
    ['data.sql.gz', data],
    ['roles.sql.gz', roles],
  ]) {
    const compressed = gzipSync(Buffer.from(content, 'utf8'), { level: 9 });
    writeFileSync(join(root, name), compressed);
    manifest.files.push({
      name,
      bytes: compressed.byteLength,
      sha256: sha256(compressed),
    });
  }
  writeFileSync(join(root, 'MANIFIESTO.json'), JSON.stringify(manifest));

  const cases = [];
  const check = (label, expectedProblem) => {
    const result = verifyManifest(root);
    const ok =
      expectedProblem === null
        ? result.problems.length === 0
        : result.problems.some((problem) => problem.includes(expectedProblem));
    cases.push({ caso: label, detectado: ok, problemas: result.problems });
  };
  check('artefacto sano', null);

  const dataFile = join(root, 'data.sql.gz');
  const goodData = readFileSync(dataFile);
  writeFileSync(
    dataFile,
    gzipSync(
      Buffer.from(
        data.replace('COPY "public"."a"', 'COPY "public"."x"'),
        'utf8',
      ),
    ),
  );
  check('bloque COPY de una tabla con filas ausente', 'falta el bloque COPY');
  writeFileSync(dataFile, goodData);

  writeFileSync(
    dataFile,
    gzipSync(
      Buffer.from(data.replace('session_replication_role', 'select 1'), 'utf8'),
    ),
  );
  check('sin session_replication_role', 'no desactivan los triggers');
  writeFileSync(dataFile, goodData);

  const tampered = Buffer.from(goodData);
  tampered[5] = tampered[5] ^ 0xff;
  writeFileSync(dataFile, tampered);
  check('sha256 manipulado', 'el sha256 no coincide');
  writeFileSync(dataFile, goodData);

  writeFileSync(
    join(root, 'schema.sql.gz'),
    gzipSync(Buffer.from('CREATE TABLE public.otra (id int);', 'utf8')),
  );
  check('esquema sin pgvector', 'extensión vector');

  // Los conteos derivados del volcado son el único contraste posible cuando no
  // se puede leer la base viva (--linked): deben contar `public` y descartar el
  // resto, o `--restore-check` compararía tablas de Auth que no restaura.
  const fromDump = countCopyRows(data);
  cases.push({
    caso: 'conteo derivado del volcado',
    detectado: fromDump.a === 1 && !('users' in fromDump),
    problemas: fromDump,
  });
  const extracted = extractSchemaData(data, 'public');
  cases.push({
    caso: 'extracción de datos public',
    detectado:
      extracted.includes('COPY "public"."a"') && !extracted.includes('auth'),
    problemas: extracted ? [] : ['la extracción quedó vacía'],
  });

  console.log(JSON.stringify({ selfTest: root, cases }, null, 2));
  rmSync(root, { recursive: true, force: true });
  const failed = cases.filter((item) => !item.detectado);
  if (failed.length) {
    console.error(
      `La verificación no detectó: ${failed.map((item) => item.caso).join(', ')}`,
    );
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
