#!/usr/bin/env node
// Respaldo restaurable de AVEND ASESOR: esquema, roles y datos por el pooler, más
// una copia de Storage, en una carpeta fechada, comprimida y verificada.
//
// Motivo: la checklist de operación advierte que hoy no hay respaldos
// restaurables (plan Free de Supabase). Este script produce un artefacto que sí
// se puede restaurar y lo demuestra sin depender de la memoria de nadie.
//
//   node scripts/backup-supabase.mjs --db-url postgresql://... --label local
//   node scripts/backup-supabase.mjs --db-url postgresql://... --confirm-production-backup --allow-non-production-project
//     (solo para respaldar a propósito otro Supabase alojado; --linked no lo admite)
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
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { gzipSync, gunzipSync } from 'node:zlib';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';

// Proyecto productivo autorizado: `--linked` se niega a trabajar con otro.
export const PRODUCTION_PROJECT_REF = 'qwdjcuhbfbrpyqsglyrv';
const POSTGRES_DOCKER_IMAGE = 'public.ecr.aws/supabase/postgres:17.6.1.155';
// La restauración de prueba solo se permite sobre el Postgres local del CLI: la
// imagen es la garantía de que el contenedor es desechable y no un servidor ajeno.
const LOCAL_POSTGRES_IMAGE = /^public\.ecr\.aws\/supabase\/postgres:/u;
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STORAGE_BUCKETS = [
  'normative-documents',
  'consultation-case-attachments',
];
const SCRATCH_PREFIX = 'restore_check_';
// Objetos que en Supabase crea la plataforma y que el volcado da por hechos. Se
// crean con la forma mínima que el esquema necesita para aplicarse sin errores,
// de modo que la restauración de prueba corre con ON_ERROR_STOP=1 y ningún error
// se descarta: si algo falla, el respaldo no se declara bueno.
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
create table if not exists auth.users (
  id uuid primary key,
  email text,
  created_at timestamptz,
  updated_at timestamptz
);
create or replace function auth.uid() returns uuid language sql stable as $fn$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$fn$;
create or replace function auth.role() returns text language sql stable as $fn$
  select nullif(current_setting('request.jwt.claim.role', true), '');
$fn$;
create or replace function auth.jwt() returns jsonb language sql stable as $fn$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb;
$fn$;
do $publication$ begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
end $publication$;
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
  return (
    process.argv.includes(name) ||
    process.argv.some((argument) => argument.startsWith(`${name}=`))
  );
}

function timestamp() {
  return new Date().toISOString().replaceAll(/[:.]/gu, '-');
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function decodePart(value, part) {
  try {
    return decodeURIComponent(value);
  } catch {
    failure(
      `La cadena de conexión tiene un porcentaje suelto en ${part}; codifícalo como %25.`,
    );
  }
}

/**
 * Descompone la cadena de conexión. Devuelve también usuario y contraseña
 * (decodificados) porque psql los necesita; el manifiesto solo guarda host,
 * puerto, base y proyecto, nunca credenciales.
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
    decodePart(url.pathname.replace(/^\//u, ''), 'el nombre de la base') ||
    'postgres';
  const user = decodePart(url.username, 'el usuario');
  const directRef = /^db\.(?<ref>[a-z0-9]+)\.supabase\.co$/u.exec(url.hostname)
    ?.groups?.ref;
  const poolerRef = /^postgres\.(?<ref>[a-z0-9]+)$/u.exec(user)?.groups?.ref;
  const supabaseHosted = /(?:^|\.)supabase\.(?:co|com)$/u.test(url.hostname);
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : 5432,
    database,
    user,
    password: decodePart(url.password, 'la contraseña'),
    projectRef: directRef ?? poolerRef ?? null,
    supabaseHosted,
  };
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

/**
 * Localiza el CLI de Supabase y lo ejecuta sin pasar por `cmd`: con `cmd /c
 * supabase.cmd` Windows expandía los `%VAR%` que aparecieran dentro de la cadena
 * de conexión y el respaldo apuntaba a otro servidor. Se prefiere el binario
 * nativo que el paquete npm deja en `@supabase/cli-<plataforma>`.
 */
const CLI_BINARY_PACKAGES = [
  'cli-windows-x64',
  'cli-windows-arm64',
  'cli-darwin-x64',
  'cli-darwin-arm64',
  'cli-linux-x64',
  'cli-linux-arm64',
];
let supabaseBinary;

function resolveSupabaseBinary() {
  if (supabaseBinary) return supabaseBinary;
  const explicit = process.env.SUPABASE_CLI;
  if (explicit) {
    if (!existsSync(explicit)) {
      failure(`SUPABASE_CLI apunta a una ruta que no existe: ${explicit}`);
    }
    supabaseBinary = explicit;
    return supabaseBinary;
  }
  const binaryName = process.platform === 'win32' ? 'supabase.exe' : 'supabase';
  const roots = [join(REPO_ROOT, 'node_modules')];
  // Prefijo global de npm: `%APPDATA%\npm` en Windows, `/usr/local` en Unix.
  if (process.env.APPDATA) {
    roots.push(join(process.env.APPDATA, 'npm', 'node_modules'));
  }
  roots.push(
    join(dirname(process.execPath), 'node_modules'),
    '/usr/local/lib/node_modules',
    '/usr/lib/node_modules',
  );
  for (const root of roots) {
    for (const name of CLI_BINARY_PACKAGES) {
      const candidate = join(
        root,
        'supabase',
        'node_modules',
        '@supabase',
        name,
        'bin',
        binaryName,
      );
      if (existsSync(candidate)) {
        supabaseBinary = candidate;
        return supabaseBinary;
      }
    }
  }
  if (process.platform !== 'win32') {
    supabaseBinary = 'supabase';
    return supabaseBinary;
  }
  failure(
    'No se encontró el CLI de Supabase. Instálalo (npm install -g supabase) o define SUPABASE_CLI con la ruta al ejecutable.',
  );
}

function runSupabaseCli(args, label) {
  const result = run(resolveSupabaseBinary(), args, { cwd: REPO_ROOT });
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
    run(
      'docker',
      [
        'run',
        '--rm',
        // Sin valor: Docker toma `PGPASSWORD` del entorno del proceso, así la
        // contraseña no aparece en la lista de procesos ni en el historial.
        '-e',
        'PGPASSWORD',
        POSTGRES_DOCKER_IMAGE,
        'psql',
        connection,
        '-tAc',
        query,
      ],
      { env: { ...process.env, PGPASSWORD: target.password } },
    );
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

/**
 * Bloques `COPY` de un volcado de datos, con su número de filas y si llegaron a
 * cerrarse con `\.`. Un bloque sin cerrar significa que el volcado se cortó: es
 * la diferencia entre «el respaldo está incompleto» y «el respaldo está vacío».
 */
export function copyBlocks(dataSql) {
  const blocks = [];
  const header = /^COPY "(?<schema>[^"]+)"\."(?<table>[^"]+)"/u;
  let current = null;
  for (const line of dataSql.split(/\r?\n/u)) {
    const match = header.exec(line);
    if (match?.groups) {
      current = {
        schema: match.groups.schema,
        table: match.groups.table,
        rows: 0,
        closed: false,
      };
      blocks.push(current);
      continue;
    }
    if (!current) continue;
    if (line === '\\.') {
      current.closed = true;
      current = null;
      continue;
    }
    current.rows += 1;
  }
  return blocks;
}

/** Cabeceras `COPY "esquema"."tabla"` presentes en un volcado de datos. */
export function copyTables(dataSql) {
  return new Set(
    copyBlocks(dataSql).map((block) => `${block.schema}.${block.table}`),
  );
}

/**
 * Cuenta las filas de cada bloque `COPY "public"."tabla"` del propio volcado.
 * Es el respaldo cuando no se puede consultar la base viva (por ejemplo con
 * `--linked`): sin conteos, `--restore-check` no tendría con qué contrastar la
 * restauración y un respaldo no verificado no sirve.
 */
export function countCopyRows(dataSql) {
  const rows = {};
  for (const block of copyBlocks(dataSql)) {
    if (block.schema !== 'public') continue;
    rows[block.table] = (rows[block.table] ?? 0) + block.rows;
  }
  return rows;
}

/** Tablas del esquema `public` que el volcado de esquema declara. */
export function schemaPublicTables(schemaSql) {
  const tables = new Set();
  for (const line of schemaSql.split(/\r?\n/u)) {
    if (!line.startsWith('CREATE TABLE ')) continue;
    const match =
      /^CREATE TABLE (?:IF NOT EXISTS )?(?:"(?<qs>[^"]+)"|(?<s>[A-Za-z_][\w$]*))\.(?:"(?<qt>[^"]+)"|(?<t>[A-Za-z_][\w$]*))/u.exec(
        line,
      );
    const schema = match?.groups?.qs ?? match?.groups?.s;
    const table = match?.groups?.qt ?? match?.groups?.t;
    if (schema === 'public' && table) tables.add(table);
  }
  return tables;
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
 *
 * La comprobación decisiva es el cruce entre el esquema y los datos: cada tabla
 * `public` que el esquema crea debe tener su bloque `COPY`. Sin ese cruce, un
 * volcado de datos cortado a la mitad se daba por bueno con cero problemas, y
 * `--restore-check` comparaba el archivo cortado contra sí mismo.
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
  const declaredTables = schemaPublicTables(schemaSql);
  if (declaredTables.size === 0) add('el esquema no contiene tablas public.');
  if (
    typeof manifest.counts?.publicTables === 'number' &&
    manifest.counts.publicTables > 0 &&
    declaredTables.size < manifest.counts.publicTables
  ) {
    add(
      `el esquema trae ${declaredTables.size} tablas y la base tenía ${manifest.counts.publicTables}.`,
    );
  }

  const blocks = copyBlocks(dataSql);
  if (blocks.length === 0) add('los datos no contienen bloques COPY.');
  const unclosed = blocks.find((block) => !block.closed);
  if (unclosed) {
    add(
      `el bloque COPY de ${unclosed.schema}.${unclosed.table} quedó sin cerrar: el volcado está cortado.`,
    );
  }
  const blockTables = new Set(
    blocks.map((block) => `${block.schema}.${block.table}`),
  );
  const withoutData = [...declaredTables].filter(
    (table) => !blockTables.has(`public.${table}`),
  );
  if (withoutData.length) {
    const sample = withoutData.slice(0, 5).join(', ');
    add(
      `los datos no traen bloque COPY de ${withoutData.length} tabla(s) del esquema: ${sample}${withoutData.length > 5 ? '…' : ''}.`,
    );
  }
  if (!blockTables.has('auth.users')) {
    add('los datos no incluyen auth.users (se perderían los usuarios).');
  }
  if (!/session_replication_role/u.test(dataSql)) {
    add('los datos no desactivan los triggers (session_replication_role).');
  }
  if (manifest.counts?.rows) {
    for (const [table, expected] of Object.entries(manifest.counts.rows)) {
      if (expected <= 0) continue;
      const block = blocks.find(
        (item) => item.schema === 'public' && item.table === table,
      );
      if (!block) {
        add(`falta el bloque COPY de public.${table} (${expected} filas).`);
      } else if (block.closed && block.rows !== expected) {
        add(
          `public.${table}: el bloque tiene ${block.rows} filas y el manifiesto declara ${expected}.`,
        );
      }
    }
  }

  if (!/ALTER ROLE "anon"/u.test(rolesSql)) {
    add('los roles no ajustan anon (faltarían los límites de sesión).');
  }
  return problems;
}

/** Comprueba en disco los objetos de Storage declarados en el manifiesto. */
function verifyStorageFiles(backupDirectory, storage, add) {
  if (!storage || typeof storage !== 'object') return 0;
  if (storage.requested && storage.skippedReason) {
    add(
      `el Storage no se copió (${storage.skippedReason}) aunque se había pedido.`,
    );
  }
  let objects = 0;
  for (const bucket of storage.buckets ?? []) {
    for (const file of bucket.files ?? []) {
      objects += 1;
      const path = join(
        backupDirectory,
        'storage',
        bucket.bucket,
        ...String(file.path).split('/'),
      );
      if (!existsSync(path)) {
        add(`falta el objeto de Storage ${bucket.bucket}/${file.path}.`);
        continue;
      }
      const raw = readFileSync(path);
      if (raw.byteLength !== file.bytes) {
        add(`Storage ${bucket.bucket}/${file.path}: el tamaño no coincide.`);
      }
      if (sha256(raw) !== file.sha256) {
        add(`Storage ${bucket.bucket}/${file.path}: el sha256 no coincide.`);
      }
    }
  }
  return objects;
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
  const add = (message) => problems.push(message);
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
  const storageObjects = verifyStorageFiles(
    backupDirectory,
    manifest.storage,
    add,
  );
  return { manifest, problems, schemaSql, dataSql, rolesSql, storageObjects };
}

/** Proyecto al que apunta una URL de Storage, o `null` si es un endpoint local. */
function storageProjectRef(url) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    failure('SUPABASE_URL/API_URL no es una URL válida.');
  }
  if (['127.0.0.1', 'localhost', '::1'].includes(host)) return null;
  return /^(?<ref>[a-z0-9]+)\.supabase\.co$/u.exec(host)?.groups?.ref ?? 'otro';
}

async function backupStorage(directory, { enabled, expectedRef }) {
  const empty = { requested: enabled, skippedReason: null, buckets: [] };
  if (!enabled) return empty;
  // Nombres antiguos (`supabase status -o env` con el CLI 2.x) y nuevos (3.x:
  // `API_URL` y `SECRET_KEY`) para que el mismo script sirva con ambos.
  const url = process.env.SUPABASE_URL ?? process.env.API_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? process.env.SECRET_KEY;
  if (!url || !key) {
    console.log(
      'AVISO Storage: sin SUPABASE_URL/API_URL y SUPABASE_SERVICE_ROLE_KEY/SECRET_KEY en el entorno; se omite la copia de Storage.',
    );
    return {
      ...empty,
      skippedReason: 'faltan SUPABASE_URL/API_URL o la clave de servicio',
    };
  }
  // Las credenciales deben ser las del mismo proyecto que se respalda: si no,
  // se copiaría el Storage de otro sitio dentro de una carpeta «producción».
  const storageRef = storageProjectRef(url);
  if (storageRef !== expectedRef) {
    failure(
      `Las credenciales de Storage apuntan a ${storageRef === null ? 'un Supabase local' : `otro proyecto (${storageRef})`} y el respaldo es de ${expectedRef ?? 'un Supabase local'}. Define SUPABASE_URL/API_URL del proyecto respaldado o usa --no-storage.`,
    );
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
    const files = [];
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
      files.push({ path, bytes: buffer.byteLength, sha256: sha256(buffer) });
    }
    buckets.push({ bucket, objects: objects.length, bytes, files });
  }
  return { ...empty, buckets };
}

/**
 * Guarda de proyecto productivo, pura para poder probarla sin red ni enlace.
 * Devuelve el motivo del rechazo o `null` si el ref está autorizado. Nunca
 * incluye la cadena de conexión ni credenciales en el mensaje.
 */
export function productionProjectRefProblem(
  ref,
  subject = 'El proyecto enlazado',
  allowOther = false,
) {
  if (allowOther || ref === PRODUCTION_PROJECT_REF) return null;
  return `${subject} (${ref || 'desconocido'}) no es el productivo autorizado (${PRODUCTION_PROJECT_REF}).`;
}

/**
 * Ref de Storage que debe coincidir con el respaldo. En `--linked` la guarda ya
 * verificó que el proyecto es el productivo; con `--db-url` manda la cadena.
 * Un Supabase local sigue esperando Storage local (`null`).
 */
export function expectedStorageProjectRef(connection, linked) {
  return connection?.projectRef ?? (linked ? PRODUCTION_PROJECT_REF : null);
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
  const problem = productionProjectRefProblem(ref);
  if (problem) failure(problem);
}

/** La etiqueta acaba en una ruta: se limita a caracteres seguros. */
function sanitizeLabel(label) {
  const clean = String(label)
    .replaceAll(/[^\w.-]/gu, '-')
    .replaceAll(/-{2,}/gu, '-');
  if (!clean || clean === '.' || clean === '..' || clean.includes('..')) {
    failure(
      'La etiqueta del respaldo no es válida: usa letras, números, guiones o puntos.',
    );
  }
  return clean;
}

async function createBackup() {
  // `--db-url` queda en la lista de procesos del sistema; `BACKUP_DB_URL` no.
  const dbUrl = optionValue('--db-url') ?? process.env.BACKUP_DB_URL;
  const linked = flag('--linked');
  if (!dbUrl && !linked) {
    failure('Indica --db-url <cadena>, define BACKUP_DB_URL o usa --linked.');
  }
  if (dbUrl && linked) {
    failure(
      'Elige --db-url o --linked, no ambos: el respaldo tiene un solo origen.',
    );
  }
  const confirmed = flag('--confirm-production-backup');
  const allowNonProductionFlag = '--allow-non-production-project';
  if (
    process.argv.some((argument) =>
      argument.startsWith(`${allowNonProductionFlag}=`),
    )
  ) {
    failure(`${allowNonProductionFlag} no admite valor.`);
  }
  const allowNonProductionProject = process.argv.includes(allowNonProductionFlag);
  if (linked && allowNonProductionProject) {
    failure(
      '--allow-non-production-project solo se admite con --db-url de un Supabase alojado.',
    );
  }
  if (linked) {
    if (!confirmed) {
      failure(
        'Falta --confirm-production-backup: no se copia producción por accidente.',
      );
    }
    assertAuthorizedProductionProjectRef();
  }
  const connection = dbUrl ? parseConnection(dbUrl) : null;
  if (allowNonProductionProject && !connection?.supabaseHosted) {
    failure(
      '--allow-non-production-project solo se admite con --db-url de un Supabase alojado.',
    );
  }
  if (connection?.supabaseHosted) {
    const problem = productionProjectRefProblem(
      connection.projectRef,
      'La conexión apunta al proyecto',
      allowNonProductionProject,
    );
    if (problem) {
      failure(
        `${problem} Si respaldas otro proyecto a propósito, añade --allow-non-production-project.`,
      );
    }
  }
  if (connection?.supabaseHosted && !confirmed) {
    failure(
      'La cadena de conexión apunta a un Supabase alojado: añade --confirm-production-backup.',
    );
  }
  const target = connection
    ? {
        host: connection.host,
        port: connection.port,
        database: connection.database,
        projectRef: connection.projectRef,
      }
    : null;
  const label = sanitizeLabel(
    optionValue('--label') ?? (linked ? 'produccion' : 'local'),
  );
  const stamp = timestamp();
  const outputRoot = resolve(
    optionValue('--out') ??
      resolve(
        process.env.LOCALAPPDATA ?? process.env.HOME ?? '.',
        '..',
        'AvendAsesor-backups',
      ),
  );
  mkdirSync(outputRoot, { recursive: true });
  const finalDirectory = resolve(outputRoot, `avend-backup-${stamp}-${label}`);
  // Se construye aparte y se renombra al terminar: una carpeta a medias no puede
  // confundirse con un respaldo válido.
  const directory = `${finalDirectory}.partial`;
  mkdirSync(directory, { recursive: false });

  try {
    const files = [];
    const dumps = {};
    for (const [name, args, description] of [
      ['schema.sql', ['--keep-comments'], 'esquema'],
      ['data.sql', ['--data-only', '--use-copy'], 'datos'],
      ['roles.sql', ['--role-only'], 'roles'],
    ]) {
      const rawPath = join(directory, name);
      const raw = dbUrl
        ? dumpToFile(
            dbUrl,
            args,
            rawPath,
            `No se pudo volcar el ${description}`,
          )
        : dumpToFileLinked(
            args,
            rawPath,
            `No se pudo volcar el ${description}`,
          );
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

    // Los conteos se leen **después** del volcado: leerlos antes producía un
    // falso «no coincide» si alguien escribía durante la copia.
    const counts = dbUrl
      ? readRowCounts(dbUrl)
      : { available: false, rows: null, reason: null };
    if (!counts.available) {
      console.log(
        `AVISO conteo: no se pudo leer la base viva (${counts.reason ?? 'sin detalle'}); el manifiesto no contrastará filas.`,
      );
    }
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

    const storage = await backupStorage(directory, {
      enabled: !flag('--no-storage'),
      expectedRef: expectedStorageProjectRef(connection, linked),
    });
    storage.objects = storage.buckets.reduce(
      (total, bucket) => total + bucket.objects,
      0,
    );
    storage.bytes = storage.buckets.reduce(
      (total, bucket) => total + bucket.bytes,
      0,
    );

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
      storage,
      productionConfirmed: confirmed,
    };
    writeFileSync(
      join(directory, 'MANIFIESTO.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );

    // Solo ahora la carpeta es un respaldo: se renombra y se verifica en su
    // ubicación definitiva, que es la que quedará escrita en VERIFICACION.txt.
    renameSync(directory, finalDirectory);
    const result = verifyManifest(finalDirectory);
    const storageLine = storage.requested
      ? storage.skippedReason
        ? `omitido (${storage.skippedReason})`
        : `${result.storageObjects} (con sha256 por objeto)`
      : 'no solicitado (--no-storage)';
    writeFileSync(
      join(finalDirectory, 'VERIFICACION.txt'),
      [
        `Respaldo: ${finalDirectory}`,
        `Creado: ${manifest.createdAt}`,
        `Origen: ${manifest.target.host}${manifest.target.port ? `:${manifest.target.port}` : ''}/${manifest.target.database ?? ''}`,
        `Tablas public: ${manifest.counts.publicTables ?? 'no contrastado'} (conteos: ${countsSource === 'live' ? 'leídos de la base viva' : countsSource === 'dump' ? 'derivados del volcado' : 'sin conteos'})`,
        `Objetos de Storage: ${storageLine}`,
        `Verificación: ${result.problems.length === 0 ? 'OK' : 'CON PROBLEMAS'}`,
        ...result.problems.map((problem) => ` - ${problem}`),
        '',
      ].join('\n'),
    );
    return {
      directory: finalDirectory,
      manifest,
      problems: result.problems,
    };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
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

/** Imagen del contenedor: es la prueba de que es el Postgres local del CLI. */
function containerImage(container) {
  const result = run('docker', [
    'inspect',
    '--format',
    '{{.Config.Image}}',
    container,
  ]);
  if (!result.ok) failure(`No existe el contenedor ${container}.`);
  return result.stdout.trim();
}

/** Objetos que el esquema declara, para contrastarlos tras la restauración. */
export function countSchemaObjects(schemaSql) {
  const lines = schemaSql.split(/\r?\n/u);
  return {
    functions: lines.filter((line) =>
      /^CREATE (?:OR REPLACE )?FUNCTION "public"\./u.test(line),
    ).length,
    policies: lines.filter((line) =>
      /^CREATE POLICY .*? ON "public"\./u.test(line),
    ).length,
  };
}

/**
 * Restauración de prueba en una base desechable del MISMO servidor local. Es la
 * única prueba que demuestra que el respaldo sirve: aplica el esquema y los
 * datos con ON_ERROR_STOP, compara tablas, funciones y políticas, y borra la
 * base al terminar. Se niega a ejecutarse fuera del Postgres local de Supabase.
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
  const image = containerImage(container);
  if (!LOCAL_POSTGRES_IMAGE.test(image)) {
    failure(
      `El contenedor ${container} usa la imagen ${image}, que no es el Postgres local de Supabase: la restauración de prueba no se ejecuta fuera de él.`,
    );
  }
  if (!flag('--confirm-restore-check')) {
    failure(
      'Falta --confirm-restore-check: la prueba crea y borra una base dentro del contenedor indicado.',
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
  const countsSource = verified.manifest.counts?.source ?? null;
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
  console.log(
    `Contenedor de la prueba: ${container} (${image}); base desechable derivada de ${countsSource === 'live' ? 'conteos de la base viva' : 'conteos del volcado'}.`,
  );
  // Los archivos temporales viven fuera del respaldo: un Ctrl+C no deja datos en
  // claro dentro de la carpeta que se conserva.
  const workDirectory = mkdtempSync(join(tmpdir(), 'avend-restore-'));
  const remote = `/tmp/${scratch}`;
  try {
    if (!psql('postgres', ['-c', 'select 1']).ok) {
      failure(`No se pudo entrar al contenedor ${container}.`);
    }
    if (!psql('postgres', ['-c', `create database "${scratch}"`]).ok) {
      failure('No se pudo crear la base desechable.');
    }
    const preludePath = join(workDirectory, 'prelude.sql');
    writeFileSync(preludePath, PRELUDE_SQL);
    copyIntoContainer(container, preludePath, `${remote}-prelude.sql`);
    // El esquema se copia ya descomprimido: `psql -f` no lee gzip y el error se
    // confundiría con un respaldo roto.
    const schemaPath = join(workDirectory, 'schema.sql');
    writeFileSync(schemaPath, verified.schemaSql);
    copyIntoContainer(container, schemaPath, `${remote}-schema.sql`);
    const publicDataPath = join(workDirectory, 'public-data.sql');
    writeFileSync(
      publicDataPath,
      extractSchemaData(verified.dataSql, 'public'),
    );
    copyIntoContainer(container, publicDataPath, `${remote}-public-data.sql`);

    const preludeRun = psql(scratch, [
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      `${remote}-prelude.sql`,
    ]);
    if (!preludeRun.ok) {
      failure(
        `No se pudo preparar la base desechable: ${firstLine(preludeRun.stderr)}`,
      );
    }
    const schemaRun = psql(scratch, [
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      `${remote}-schema.sql`,
    ]);
    if (!schemaRun.ok) {
      failure(
        `El esquema no se restauró: ${firstLine(schemaRun.stderr)} ${firstLine(schemaRun.stdout)}`,
      );
    }
    const dataRun = psql(scratch, [
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      `${remote}-public-data.sql`,
    ]);
    if (!dataRun.ok) {
      failure(`Los datos no se restauraron: ${firstLine(dataRun.stderr)}`);
    }
    const mismatches = [];
    for (const [table, expected] of Object.entries(expectedRows)) {
      // El nombre viene de un archivo que se puede manipular: nunca se interpola
      // sin comprobarlo primero.
      if (!/^[A-Za-z_][\w$]*$/u.test(table)) {
        mismatches.push(`${table}: nombre de tabla inválido en el manifiesto.`);
        continue;
      }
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
    // Las filas no bastan: una función que no se creó por una dependencia rota
    // deja un esquema incompleto con las tablas y los datos en su sitio.
    const declared = countSchemaObjects(verified.schemaSql);
    for (const [label, query, expected] of [
      [
        'funciones',
        "select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'",
        declared.functions,
      ],
      [
        'políticas',
        "select count(*) from pg_policies where schemaname = 'public'",
        declared.policies,
      ],
    ]) {
      if (expected === 0) continue;
      const read = psql(scratch, ['-tAc', query]);
      const restored = Number(read.stdout.trim());
      if (!read.ok) {
        mismatches.push(`${label}: no se pudieron contar en la restauración.`);
      } else if (restored !== expected) {
        mismatches.push(`${label}: ${restored} restauradas de ${expected}.`);
      }
    }
    if (mismatches.length) {
      failure(
        `La restauración no coincide: ${mismatches.slice(0, 5).join(' | ')}`,
      );
    }
    console.log(
      `Restauración de prueba OK: ${Object.keys(expectedRows).length} tablas, ${declared.functions} funciones y ${declared.policies} políticas contrastadas en ${container}/${scratch}.`,
    );
    return {
      directory,
      scratch,
      tables: Object.keys(expectedRows).length,
      functions: declared.functions,
      policies: declared.policies,
      countsSource,
    };
  } finally {
    psql('postgres', [
      '-c',
      `drop database if exists "${scratch}" with (force)`,
    ]);
    rmSync(workDirectory, { recursive: true, force: true });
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
 * sintético, comprueba que pasa, y después lo sabotea de formas distintas. Cada
 * sabotaje debe ser detectado o el script se declara no confiable.
 */
function runSelfTest() {
  const root = resolve(tmpdir(), `avend-backup-selftest-${timestamp()}`);
  mkdirSync(root, { recursive: true });
  const schema = [
    'CREATE EXTENSION IF NOT EXISTS "vector" WITH SCHEMA "extensions";',
    'CREATE TABLE "public"."a" (id uuid primary key);',
    'CREATE TABLE "public"."b" (id uuid primary key);',
    'ALTER TABLE "public"."a" ENABLE ROW LEVEL SECURITY;',
    'ALTER TABLE "public"."b" ENABLE ROW LEVEL SECURITY;',
  ].join('\n');
  const data = [
    'SET session_replication_role = replica;',
    'COPY "auth"."users" ("id") FROM stdin;',
    '00000000-0000-0000-0000-000000000001',
    '\\.',
    'COPY "public"."a" ("id") FROM stdin;',
    '00000000-0000-0000-0000-000000000002',
    '\\.',
    'COPY "public"."b" ("id") FROM stdin;',
    '\\.',
  ].join('\n');
  const roles = 'ALTER ROLE "anon" SET "statement_timeout" TO \'3s\';';
  const storageFile = join(root, 'storage', 'normative-documents', 'a.txt');
  const writeArtifact = ({
    schemaSql = schema,
    dataSql = data,
    rolesSql = roles,
    rows = { a: 1, b: 0 },
    storage,
  } = {}) => {
    const manifest = {
      files: [],
      counts: { source: 'live', publicTables: 2, rows },
      storage: storage ?? {
        requested: false,
        skippedReason: null,
        buckets: [],
      },
    };
    if (storage) {
      mkdirSync(dirname(storageFile), { recursive: true });
      writeFileSync(storageFile, 'contenido');
      storage.buckets = [
        {
          bucket: 'normative-documents',
          objects: 1,
          bytes: 9,
          files: [{ path: 'a.txt', bytes: 9, sha256: sha256('contenido') }],
        },
      ];
    }
    for (const [name, content] of [
      ['schema.sql.gz', schemaSql],
      ['data.sql.gz', dataSql],
      ['roles.sql.gz', rolesSql],
    ]) {
      const compressed = gzipSync(Buffer.from(content, 'utf8'), { level: 9 });
      writeFileSync(join(root, name), compressed);
      manifest.files.push({
        name,
        bytes: compressed.byteLength,
        sha256: sha256(compressed),
      });
    }
    writeFileSync(
      join(root, 'MANIFIESTO.json'),
      JSON.stringify(manifest, null, 2),
    );
    return manifest;
  };

  const cases = [];
  const check = (label, expectedProblem, artifact) => {
    writeArtifact(artifact);
    const result = verifyManifest(root);
    const ok =
      expectedProblem === null
        ? result.problems.length === 0
        : result.problems.some((problem) => problem.includes(expectedProblem));
    cases.push({ caso: label, detectado: ok, problemas: result.problems });
  };

  check('artefacto sano', null);
  check(
    'volcado cortado a la mitad: el último bloque no cierra',
    'quedó sin cerrar',
    {
      dataSql: data.slice(
        0,
        data.indexOf('\n', data.lastIndexOf('COPY "public"."b"')),
      ),
    },
  );
  check('se pierde una tabla con filas del volcado', 'no traen bloque COPY', {
    dataSql: data.replace('COPY "public"."a" ("id") FROM stdin;', ''),
  });
  check(
    'el volcado trae menos filas que el manifiesto',
    'el manifiesto declara',
    {
      dataSql: data.replace('00000000-0000-0000-0000-000000000002\n\\.', '\\.'),
    },
  );
  check(
    'el esquema declara una tabla que no está en el volcado',
    'no traen bloque COPY',
    {
      schemaSql: `${schema}\nCREATE TABLE "public"."c" (id uuid);`,
    },
  );
  check('sin session_replication_role', 'no desactivan los triggers', {
    dataSql: data.replace('session_replication_role', 'select 1'),
  });
  check('esquema sin pgvector', 'extensión vector', {
    schemaSql: 'CREATE TABLE "public"."a" (id int);',
  });

  // El manifiesto y los archivos deben coincidir byte a byte.
  writeArtifact();
  const dataFile = join(root, 'data.sql.gz');
  const goodData = readFileSync(dataFile);
  const tampered = Buffer.from(goodData);
  tampered[5] = tampered[5] ^ 0xff;
  writeFileSync(dataFile, tampered);
  const tamperedResult = verifyManifest(root);
  cases.push({
    caso: 'sha256 manipulado',
    detectado: tamperedResult.problems.some((problem) =>
      problem.includes('el sha256 no coincide'),
    ),
    problemas: tamperedResult.problems,
  });
  writeFileSync(dataFile, goodData);

  // Storage: un objeto truncado en disco ya no pasa inadvertido.
  writeArtifact({ storage: { requested: true } });
  writeFileSync(storageFile, 'contenid');
  const storageTampered = verifyManifest(root);
  cases.push({
    caso: 'objeto de Storage truncado en disco',
    detectado: storageTampered.problems.some((problem) =>
      problem.includes('el sha256 no coincide'),
    ),
    problemas: storageTampered.problems,
  });
  rmSync(join(root, 'storage'), { recursive: true, force: true });
  writeArtifact({
    storage: {
      requested: true,
      skippedReason: 'faltan SUPABASE_URL/API_URL o la clave de servicio',
    },
  });
  const storageSkipped = verifyManifest(root);
  cases.push({
    caso: 'Storage pedido y omitido',
    detectado: storageSkipped.problems.some((problem) =>
      problem.includes('el Storage no se copió'),
    ),
    problemas: storageSkipped.problems,
  });

  // Los conteos derivados del volcado son el único contraste posible cuando no
  // se puede leer la base viva (--linked): deben contar `public` y descartar el
  // resto, o `--restore-check` compararía tablas de Auth que no restaura.
  const fromDump = countCopyRows(data);
  cases.push({
    caso: 'conteo derivado del volcado',
    detectado: fromDump.a === 1 && fromDump.b === 0 && !('users' in fromDump),
    problemas: fromDump,
  });
  const extracted = extractSchemaData(data, 'public');
  cases.push({
    caso: 'extracción de datos public',
    detectado:
      extracted.includes('COPY "public"."a"') && !extracted.includes('auth'),
    problemas: extracted ? [] : ['la extracción quedó vacía'],
  });
  const declared = countSchemaObjects(
    `${schema}\nCREATE OR REPLACE FUNCTION "public"."f"() RETURNS void LANGUAGE sql AS 'select 1';\nCREATE POLICY "p" ON "public"."a" FOR SELECT TO "authenticated" USING (true);`,
  );
  cases.push({
    caso: 'conteo de funciones y políticas del esquema',
    detectado: declared.functions === 1 && declared.policies === 1,
    problemas: declared,
  });

  // La guarda de proyecto productivo debe ser falsable sin red: si se debilita,
  // el autotest falla. El escape solo se evalúa cuando se pide expresamente.
  const guardProblems = [];
  if (PRODUCTION_PROJECT_REF !== 'qwdjcuhbfbrpyqsglyrv') {
    guardProblems.push('la constante no es el proyecto productivo del cliente');
  }
  if (productionProjectRefProblem('blxrdotroysitfyehmqw') === null) {
    guardProblems.push('no rechazó el proyecto de origen');
  }
  if (productionProjectRefProblem('otro-proyecto') === null) {
    guardProblems.push('no rechazó otro proyecto sin escape');
  }
  if (productionProjectRefProblem(null) === null) {
    guardProblems.push('no rechazó un ref desconocido');
  }
  if (productionProjectRefProblem('') === null) {
    guardProblems.push('no rechazó un ref vacío');
  }
  if (productionProjectRefProblem(PRODUCTION_PROJECT_REF) !== null) {
    guardProblems.push('rechazó el proyecto productivo');
  }
  if (
    productionProjectRefProblem('otro-proyecto', 'La conexión', true) !== null
  ) {
    guardProblems.push('el escape no autorizó otro proyecto');
  }
  cases.push({
    caso: 'guarda de proyecto productivo',
    detectado: guardProblems.length === 0,
    problemas: guardProblems,
  });

  const storageRefProblems = [];
  if (expectedStorageProjectRef(null, true) !== PRODUCTION_PROJECT_REF) {
    storageRefProblems.push(
      '--linked no exige el Storage del proyecto productivo',
    );
  }
  if (
    expectedStorageProjectRef({ projectRef: PRODUCTION_PROJECT_REF }, false) !==
    PRODUCTION_PROJECT_REF
  ) {
    storageRefProblems.push('--db-url no conserva el ref de la conexión');
  }
  if (expectedStorageProjectRef({ projectRef: null }, false) !== null) {
    storageRefProblems.push('el Supabase local dejó de esperar Storage local');
  }
  cases.push({
    caso: 'Storage del proyecto respaldado',
    detectado: storageRefProblems.length === 0,
    problemas: storageRefProblems,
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

// Solo se ejecuta como programa: importarlo desde una prueba no dispara nada.
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
