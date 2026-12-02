#!/usr/bin/env node
/**
 * Corredor de evaluación del RAG — AVEND ASESOR.
 *
 * Ejecuta el banco de casos dorados contra POST /chat/stream, puntúa cada
 * respuesta (heurística léxica + juez LLM opcional), clasifica los fallos
 * (R/G/C/E/X), genera el informe y compara contra la línea base (trinquete).
 *
 * Diseño ajustado al contrato real del API:
 *  · POST /chat/stream con {question} y Authorization: Bearer (JWT de
 *    Supabase, roles docente/admin/superadmin).
 *  · SSE con eventos: conversation, sources, token, answer, clarification,
 *    no_evidence, conversational, done, error.
 *  · Throttle de 10 consultas/min: se espacian los turnos
 *    (EVAL_INTERVALO_MS, por defecto 7 000 ms) y un 429 se reintenta una vez.
 *
 * Cero dependencias externas: Node.js puro (ESM), como el resto de scripts/.
 *
 * Uso:
 *   node scripts/eval/corredor.mjs --verificar
 *   node scripts/eval/corredor.mjs --api http://localhost:3001 --token <JWT>
 *   node scripts/eval/corredor.mjs --api https://… --con-juez
 *   node scripts/eval/corredor.mjs --actualizar-linea-base
 *
 * Variables de entorno: ver scripts/eval/env.ejemplo.
 * Códigos de salida: 0 = OK · 1 = regresión contra la línea base · 2 = error
 * de configuración (casos inválidos, sin credenciales, API inalcanzable).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { clasificar } from './clasificacion.mjs';
import { generarInforme, resumir, compararLineaBase } from './informe.mjs';
import { evaluarConJuez } from './juez.mjs';
import {
  contienePalabra,
  extraerNumeros,
  leerJson,
  marcaTiempo,
  normalizar,
  palabrasDe,
} from './utilidades.mjs';

const DIRECTORIO = path.dirname(fileURLToPath(import.meta.url));
const RUTA_CASOS = path.join(DIRECTORIO, 'casos-dorados');
const RUTA_LINEA_BASE = path.join(DIRECTORIO, 'linea-base.json');
const RUTA_REPORTES = path.join(DIRECTORIO, 'reportes');

const TIPOS_VALIDOS = ['respuesta', 'aclaracion', 'abstencion', 'conversacional'];
const ESTADOS_VALIDOS = ['borrador', 'lista'];
const PESO_TIPO = 40;
const PESO_COBERTURA = 40;
const PESO_CITAS = 20;
const COBERTURA_PUNTO = 0.7;

/** ---------- Argumentos y configuración ---------- */

function parsearArgumentos(argv) {
  const argumentos = {
    api: null,
    casos: null,
    token: null,
    verificar: false,
    soloLista: false,
    conJuez: false,
    juezTodos: false,
    actualizarLineaBase: false,
    umbral: null,
    tolerancia: 0,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const argumento = argv[i];
    switch (argumento) {
      case '--verificar':
        argumentos.verificar = true;
        break;
      case '--solo-lista':
        argumentos.soloLista = true;
        break;
      case '--con-juez':
        argumentos.conJuez = true;
        break;
      case '--juez-todos':
        argumentos.juezTodos = true;
        break;
      case '--actualizar-linea-base':
        argumentos.actualizarLineaBase = true;
        break;
      case '--api':
      case '--casos':
      case '--token':
      case '--umbral':
      case '--tolerancia':
        argumentos[argumento.slice(2)] = argv[++i];
        break;
      case '--ayuda':
      case '-h':
        process.stdout.write(AYUDA);
        process.exit(0);
        break;
      default:
        fallarConfiguracion(`Argumento desconocido: ${argumento}`);
    }
  }
  return argumentos;
}

const AYUDA = `Corredor de evaluación RAG — AVEND ASESOR

Opciones:
  --verificar               Solo valida la sintaxis y el esquema de los casos (sin llamar al API).
  --api <url>               URL base del API (por defecto EVAL_API_URL o http://localhost:3001).
  --casos <ruta>            Archivo o directorio de casos (por defecto scripts/eval/casos-dorados).
  --token <jwt>             JWT de Supabase; si se omite, se usa EVAL_TOKEN o el login por contraseña.
  --solo-lista              Ejecuta únicamente los casos con estado "lista".
  --con-juez                Evalúa con el juez LLM los fallos (requiere OPENROUTER_API_KEY).
  --juez-todos              Evalúa con el juez todos los casos, no solo los fallos.
  --actualizar-linea-base   Tras la corrida, registra la métrica actual en linea-base.json.
  --umbral <0-100>          Puntuación mínima para aprobar un caso (por defecto 70).
  --tolerancia <0-1>        Caída tolerada de la tasa frente a la línea base (por defecto 0).
`;

function fallarConfiguracion(mensaje) {
  console.error(`[config] ${mensaje}`);
  console.error('[config] Ejecute node scripts/eval/corredor.mjs --ayuda');
  process.exit(2);
}

function construirConfiguracion(argumentos) {
  const entero = (valor, porDefecto) => {
    const numero = Number(valor);
    return Number.isFinite(numero) ? numero : porDefecto;
  };
  const umbral = entero(
    argumentos.umbral ?? process.env.EVAL_UMBRAL,
    70,
  );
  if (umbral < 0 || umbral > 100) fallarConfiguracion('--umbral debe estar entre 0 y 100');
  return {
    verificar: argumentos.verificar,
    soloLista: argumentos.soloLista,
    conJuez: argumentos.conJuez || argumentos.juezTodos,
    juezTodos: argumentos.juezTodos,
    actualizarLineaBase: argumentos.actualizarLineaBase,
    api: argumentos.api ?? process.env.EVAL_API_URL ?? 'http://localhost:3001',
    rutaCasos: argumentos.casos ?? RUTA_CASOS,
    tokenExplicito: argumentos.token ?? process.env.EVAL_TOKEN ?? null,
    intervaloMs: entero(process.env.EVAL_INTERVALO_MS, 7_000),
    tiempoEsperaMs: entero(process.env.EVAL_TIMEOUT_MS, 120_000),
    esperaReintentoMs: entero(process.env.EVAL_ESPERA_429_MS, 60_000),
    tiempoJuezMs: entero(process.env.EVAL_JUEZ_TIMEOUT_MS, 60_000),
    modeloJuez: process.env.EVAL_JUEZ_MODELO ?? 'qwen/qwen4-max',
    umbral,
    tolerancia: Math.max(
      0,
      Math.min(1, Number(argumentos.tolerancia) || 0),
    ),
  };
}

/** ---------- Carga y validación de casos ---------- */

function cargarCasos(ruta) {
  let archivos;
  try {
    const info = fs.statSync(ruta);
    archivos = info.isDirectory()
      ? fs
          .readdirSync(ruta)
          .filter((nombre) => nombre.endsWith('.json'))
          .sort()
          .map((nombre) => path.join(ruta, nombre))
      : [ruta];
  } catch {
    throw new Error(`No existe la ruta de casos: ${ruta}`);
  }
  if (!archivos.length) throw new Error(`Sin archivos .json en ${ruta}`);

  const casos = [];
  for (const archivo of archivos) {
    const contenido = leerJson(archivo);
    const lista = Array.isArray(contenido)
      ? contenido
      : Array.isArray(contenido?.casos)
        ? contenido.casos
        : null;
    if (!lista) {
      throw new Error(
        `${archivo}: se espera un array de casos o {"casos": [...]}`,
      );
    }
    casos.push(...lista.map((caso) => ({ ...caso, _archivo: archivo })));
  }

  const errores = [];
  const ids = new Set();
  for (const caso of casos) {
    const donde = `${caso._archivo} · ${caso.id ?? '(sin id)'}`;
    if (typeof caso.id !== 'string' || !caso.id) errores.push(`${donde}: falta "id"`);
    else if (ids.has(caso.id)) errores.push(`${donde}: "id" duplicado`);
    else ids.add(caso.id);
    if (typeof caso.titulo !== 'string' || !caso.titulo)
      errores.push(`${donde}: falta "titulo"`);
    if (typeof caso.dominio !== 'string' || !caso.dominio)
      errores.push(`${donde}: falta "dominio"`);
    if (!ESTADOS_VALIDOS.includes(caso.estado))
      errores.push(`${donde}: "estado" debe ser ${ESTADOS_VALIDOS.join(' o ')}`);
    const preguntaUnica = typeof caso.pregunta === 'string' && caso.pregunta.trim();
    const turnos = Array.isArray(caso.turnos) && caso.turnos.length;
    if (!preguntaUnica && !turnos) errores.push(`${donde}: falta "pregunta" o "turnos"`);
    if (preguntaUnica && turnos) errores.push(`${donde}: usar "pregunta" o "turnos", no ambos`);
    if (turnos && (!caso.turnos.every((t) => typeof t === 'string' && t.trim()) || caso.turnos.length > 5))
      errores.push(`${donde}: "turnos" debe ser 1 a 5 preguntas`);
    const esperado = caso.resultado_esperado;
    if (!esperado || typeof esperado !== 'object') {
      errores.push(`${donde}: falta "resultado_esperado"`);
      continue;
    }
    if (!TIPOS_VALIDOS.includes(esperado.tipo))
      errores.push(`${donde}: "resultado_esperado.tipo" debe ser ${TIPOS_VALIDOS.join(' o ')}`);
    if (
      !Array.isArray(esperado.puntos_clave) ||
      !esperado.puntos_clave.length ||
      !esperado.puntos_clave.every((p) => typeof p === 'string' && p.trim())
    )
      errores.push(`${donde}: "puntos_clave" debe ser un array de frases no vacías`);
    if (!Array.isArray(esperado.normas ?? []))
      errores.push(`${donde}: "normas" debe ser un array`);
    if (typeof esperado.debe_citar !== 'boolean')
      errores.push(`${donde}: "debe_citar" debe ser booleano`);
  }
  if (errores.length) {
    console.error('[casos] Esquema inválido:');
    for (const error of errores) console.error(`  - ${error}`);
    process.exit(2);
  }
  return casos;
}

/** ---------- Autenticación ---------- */

async function obtenerToken(config) {
  if (config.tokenExplicito) return config.tokenExplicito;

  const url = process.env.EVAL_SUPABASE_URL;
  const anonKey = process.env.EVAL_SUPABASE_ANON_KEY;
  const usuario = process.env.EVAL_USUARIO;
  const clave = process.env.EVAL_CLAVE;
  if (!url || !anonKey || !usuario || !clave) {
    fallarConfiguracion(
      'Sin credenciales: defina EVAL_TOKEN, o el cuarteto EVAL_SUPABASE_URL, EVAL_SUPABASE_ANON_KEY, EVAL_USUARIO y EVAL_CLAVE (ver scripts/eval/env.ejemplo).',
    );
  }

  const respuesta = await fetch(`${url.replace(/\/$/, '')}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: usuario, password: clave }),
  });
  if (!respuesta.ok) {
    fallarConfiguracion(
      `El login de evaluación falló (HTTP ${respuesta.status}). Revise EVAL_USUARIO/EVAL_CLAVE.`,
    );
  }
  const cuerpo = await respuesta.json();
  if (!cuerpo?.access_token) {
    fallarConfiguracion('El login de evaluación no devolvió access_token.');
  }
  console.log('[auth] Login de evaluación correcto (token obtenido).');
  return cuerpo.access_token;
}

/** ---------- Consumo del stream SSE de /chat/stream ---------- */

/** Lee el cuerpo del POST como flujo y emite cada evento SSE ya parseado. */
async function* leerEventos(respuesta) {
  const lector = respuesta.body.getReader();
  const decodificador = new TextDecoder();
  let buffer = '';
  const emitir = (bloque) => {
    const evento = parsearBloque(bloque);
    if (evento) return evento;
    return null;
  };
  while (true) {
    const { done, value } = await lector.read();
    if (done) break;
    buffer += decodificador.decode(value, { stream: true });
    let corte;
    while ((corte = buffer.indexOf('\n\n')) !== -1) {
      const bloque = buffer.slice(0, corte);
      buffer = buffer.slice(corte + 2);
      const evento = emitir(bloque);
      if (evento) yield evento;
    }
  }
  buffer += decodificador.decode();
  const evento = emitir(buffer);
  if (evento) yield evento;
}

function parsearBloque(bloque) {
  let tipo = 'mensaje';
  let datos = '';
  for (const linea of bloque.split('\n')) {
    if (linea.startsWith('event:')) tipo = linea.slice(6).trim();
    else if (linea.startsWith('data:')) datos += linea.slice(5).trim();
  }
  if (!datos) return null;
  try {
    return { tipo, datos: JSON.parse(datos) };
  } catch {
    return { tipo, datos: { texto: datos } };
  }
}

/** Ejecuta un turno (una pregunta) y devuelve los eventos acumulados. */
async function ejecutarTurno(config, token, pregunta, conversationId) {
  const cuerpo = { question: pregunta };
  if (conversationId) cuerpo.conversationId = conversationId;

  const intento = async () => {
    const controlador = new AbortController();
    const temporizador = setTimeout(
      () => controlador.abort(),
      config.tiempoEsperaMs,
    );
    try {
      return await fetch(`${config.api.replace(/\/$/, '')}/chat/stream`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(cuerpo),
        signal: controlador.signal,
      });
    } finally {
      clearTimeout(temporizador);
    }
  };

  let respuesta = await intento();
  if (respuesta.status === 429) {
    console.log(
      `  [throttle] 429: esperando ${Math.round(
        config.esperaReintentoMs / 1000,
      )} s para el único reintento…`,
    );
    await esperar(config.esperaReintentoMs);
    respuesta = await intento();
  }

  if (!respuesta.ok) {
    const detalle = await respuesta.text().catch(() => '');
    return {
      tipo: 'error',
      texto: '',
      fuentes: [],
      codigo: `HTTP_${respuesta.status}`,
      detalle: `HTTP ${respuesta.status}: ${normalizar(detalle).slice(0, 180)}`,
      conversationId,
      latenciaMs: null,
      proveedor: null,
    };
  }

  const inicio = Date.now();
  const acumulado = {
    conversationId,
    textoToken: '',
    textoRespuesta: '',
    mensajeAclaracion: '',
    mensajeSinEvidencia: '',
    mensajeConversacional: '',
    fuentes: [],
    proveedor: null,
    codigoError: null,
  };

  for await (const evento of leerEventos(respuesta)) {
    switch (evento.tipo) {
      case 'conversation':
        acumulado.conversationId = evento.datos?.conversationId ?? conversationId;
        break;
      case 'sources':
        acumulado.fuentes = (evento.datos?.sources ?? []).map((fuente) => ({
          titulo: fuente.documentTitle ?? null,
          resolucion: fuente.resolutionNumber ?? null,
          tipo: fuente.documentType ?? null,
          articulo: fuente.articleReference ?? null,
          numeral: fuente.numeralReference ?? null,
          paginaInicio: fuente.pageStart ?? null,
          paginaFin: fuente.pageEnd ?? null,
          rango: fuente.rank ?? null,
          score: fuente.relevanceScore ?? null,
        }));
        break;
      case 'token':
        acumulado.textoToken += evento.datos?.text ?? '';
        break;
      case 'answer':
        acumulado.textoRespuesta = evento.datos?.text ?? '';
        break;
      case 'clarification':
        acumulado.mensajeAclaracion = evento.datos?.message ?? '';
        break;
      case 'no_evidence':
        acumulado.mensajeSinEvidencia = evento.datos?.message ?? '';
        break;
      case 'conversational':
        acumulado.mensajeConversacional = evento.datos?.message ?? '';
        break;
      case 'done':
        acumulado.proveedor = evento.datos?.provider ?? null;
        break;
      case 'error':
        acumulado.codigoError = evento.datos?.code ?? 'CHAT_STREAM_FAILED';
        break;
      default:
        break;
    }
  }

  let tipo;
  let texto;
  if (acumulado.codigoError) {
    tipo = 'error';
    texto = '';
  } else if (acumulado.mensajeAclaracion) {
    tipo = 'aclaracion';
    texto = acumulado.mensajeAclaracion;
  } else if (acumulado.mensajeSinEvidencia) {
    tipo = 'abstencion';
    texto = acumulado.mensajeSinEvidencia;
  } else if (acumulado.mensajeConversacional) {
    tipo = 'conversacional';
    texto = acumulado.mensajeConversacional;
  } else if (acumulado.textoRespuesta || acumulado.textoToken) {
    tipo = 'respuesta';
    texto = acumulado.textoRespuesta || acumulado.textoToken;
  } else {
    tipo = 'error';
    texto = '';
    acumulado.codigoError = 'SIN_CONTENIDO';
  }

  return {
    tipo,
    texto,
    fuentes: acumulado.fuentes,
    codigo: acumulado.codigoError,
    detalle: acumulado.codigoError ?? '',
    conversationId: acumulado.conversationId,
    latenciaMs: Date.now() - inicio,
    proveedor: acumulado.proveedor,
  };
}

/** Ejecuta un caso completo (posiblemente con varios turnos encadenados). */
async function ejecutarCaso(config, token, caso) {
  const turnos = caso.turnos ?? [caso.pregunta];
  let resultado = null;
  const extractosPrevios = [];
  for (const [indice, pregunta] of turnos.entries()) {
    if (indice > 0) await esperar(config.intervaloMs);
    if (indice > 0 && extractosPrevios.length) {
      console.log(`  [turno ${indice + 1}/${turnos.length}] ${pregunta}`);
    } else {
      console.log(`  ${pregunta}`);
    }
    resultado = await ejecutarTurno(
      config,
      token,
      pregunta,
      resultado?.conversationId ?? null,
    );
    if (resultado.tipo === 'error') return resultado;
    if (indice < turnos.length - 1) {
      extractosPrevios.push(resultado.texto);
    }
  }
  return resultado;
}

/** ---------- Evaluación heurística ---------- */

/** ¿El punto clave está presente en el texto? (solape de palabras de contenido). */
function puntoPresente(punto, textoNormalizado) {
  const palabras = palabrasDe(punto);
  if (!palabras.length) return false;
  const aciertos = palabras.filter((palabra) =>
    contienePalabra(textoNormalizado, palabra),
  ).length;
  return aciertos / palabras.length >= COBERTURA_PUNTO;
}

/** Puntos negativos («no …», «sin …») no se miden por solape léxico. */
function esPuntoNegativo(punto) {
  return /^\s*(no|sin|nunca|tampoco)\b/i.test(punto);
}

function normaEnFuentes(norma, fuentes) {
  const numeros = extraerNumeros(norma);
  const identificadores = fuentes
    .map((fuente) =>
      normalizar(
        `${fuente.titulo ?? ''} ${fuente.resolucion ?? ''} ${fuente.tipo ?? ''} ${fuente.articulo ?? ''}`,
      ),
    )
    .join(' ');
  if (numeros.length) {
    return numeros.every((numero) => contienePalabra(identificadores, numero));
  }
  const palabras = normalizar(norma)
    .split(/[^a-z0-9]+/u)
    .filter((palabra) => palabra.length >= 5);
  if (!palabras.length) return true;
  const aciertos = palabras.filter((palabra) =>
    identificadores.includes(palabra),
  ).length;
  return aciertos / palabras.length >= 0.5;
}

function evaluarHeuristica(caso, resultado) {
  const esperado = caso.resultado_esperado;
  const textoNormalizado = normalizar(resultado.texto);

  const tipoCorrecto = resultado.tipo === esperado.tipo;

  const puntos = esperado.puntos_clave.map((punto) => ({
    punto,
    negativo: esPuntoNegativo(punto),
    presente: puntoPresente(punto, textoNormalizado),
  }));
  const medibles = puntos.filter((punto) => !punto.negativo);
  const cobertura = medibles.length
    ? medibles.filter((punto) => punto.presente).length / medibles.length
    : puntos.length
      ? 1 // solo puntos negativos: se reservan al juez
      : 0;

  let citas = true;
  let normasFaltantes = [];
  if (esperado.debe_citar && esperado.tipo === 'respuesta') {
    const hayCita = /\[\d+\]/u.test(resultado.texto) && resultado.fuentes.length > 0;
    normasFaltantes = (esperado.normas ?? []).filter(
      (norma) => !normaEnFuentes(norma, resultado.fuentes),
    );
    citas = hayCita && normasFaltantes.length === 0;
  }

  const puntuacion = Math.round(
    (tipoCorrecto ? PESO_TIPO : 0) +
      PESO_COBERTURA * cobertura +
      (citas ? PESO_CITAS : esperado.debe_citar ? 0 : PESO_CITAS),
  );

  return {
    fuente: 'heuristica',
    tipo_correcto: tipoCorrecto,
    cobertura,
    puntos,
    citas,
    normas_faltantes: normasFaltantes,
    puntuacion,
    aprobado: puntuacion >= caso.umbralAplicado,
  };
}

/** Recalcula puntuación incorporando el veredicto del juez. */
function fusionarJuez(evaluacion, veredictoJuez, umbral) {
  const cobertura = veredictoJuez.cobertura;
  const tipoCorrecto = veredictoJuez.tipo_correcto;
  const citas = veredictoJuez.cita_adecuada;
  const puntuacion = Math.round(
    (tipoCorrecto ? PESO_TIPO : 0) +
      PESO_COBERTURA * cobertura +
      (citas ? PESO_CITAS : 0),
  );
  return {
    ...evaluacion,
    fuente: 'juez',
    tipo_correcto: tipoCorrecto,
    cobertura,
    citas,
    puntuacion,
    aprobado: puntuacion >= umbral,
    juez: veredictoJuez,
  };
}

/** ---------- Utilidades ---------- */

const esperar = (ms) => new Promise((resolver) => setTimeout(resolver, ms));

function escribirInforme(contenidoMarkdown, contenidoJson) {
  fs.mkdirSync(RUTA_REPORTES, { recursive: true });
  const marca = marcaTiempo();
  const rutaMd = path.join(RUTA_REPORTES, `informe-${marca}.md`);
  const rutaJson = path.join(RUTA_REPORTES, `resultados-${marca}.json`);
  fs.writeFileSync(rutaMd, contenidoMarkdown, 'utf8');
  fs.writeFileSync(rutaJson, contenidoJson, 'utf8');
  return { rutaMd, rutaJson };
}

/** ---------- Modo verificación (sin API) ---------- */

function modoVerificacion(casos) {
  console.log('[verificar] Esquema de casos dorados: VÁLIDO');
  const porDominio = {};
  for (const caso of casos) {
    porDominio[caso.dominio] = (porDominio[caso.dominio] ?? 0) + 1;
  }
  console.log(
    `[verificar] ${casos.length} casos · lista: ${
      casos.filter((c) => c.estado === 'lista').length
    } · borrador: ${casos.filter((c) => c.estado === 'borrador').length}`,
  );
  console.log(
    `[verificar] Dominios: ${Object.entries(porDominio)
      .map(([dominio, total]) => `${dominio} (${total})`)
      .join(' · ')}`,
  );
  for (const caso of casos) {
    if (caso.estado === 'borrador' && !caso.notas_validacion) {
      console.warn(
        `[verificar] Aviso: ${caso.id} está en borrador sin "notas_validacion".`,
      );
    }
  }
  console.log(
    '[verificar] Sin llamadas al API: modo de costo cero para CI. Listo.',
  );
}

/** ---------- Programa principal ---------- */

async function principal() {
  const argumentos = parsearArgumentos(process.argv.slice(2));
  const config = construirConfiguracion(argumentos);
  const casos = cargarCasos(config.rutaCasos);

  if (config.verificar) {
    modoVerificacion(casos);
    return 0;
  }

  const aEjecutar = config.soloLista
    ? casos.filter((caso) => caso.estado === 'lista')
    : casos;
  if (!aEjecutar.length) {
    console.log('[corrida] No hay casos que ejecutar con el filtro actual.');
    return 0;
  }

  const token = await obtenerToken(config);
  console.log(
    `[corrida] API: ${config.api} · casos: ${aEjecutar.length} · umbral: ${config.umbral}/100 · intervalo: ${config.intervaloMs} ms`,
  );

  const resultados = [];
  for (const [indice, caso] of aEjecutar.entries()) {
    console.log(
      `\n[${indice + 1}/${aEjecutar.length}] ${caso.id} — ${caso.titulo} (${caso.estado})`,
    );
    if (indice > 0) await esperar(config.intervaloMs);

    const resultado = await ejecutarCaso(config, token, caso);
    caso.umbralAplicado = config.umbral;
    let evaluacion = evaluarHeuristica(caso, resultado);
    if (
      config.conJuez &&
      (config.juezTodos || !evaluacion.aprobado) &&
      resultado.tipo !== 'error'
    ) {
      const veredicto = await evaluarConJuez(caso, resultado, evaluacion, config);
      if (veredicto) evaluacion = fusionarJuez(evaluacion, veredicto, config.umbral);
    }
    const clasificacion = clasificar(caso, resultado, evaluacion);

    console.log(
      `  → ${resultado.tipo} · cobertura ${(evaluacion.cobertura * 100).toFixed(0)}% · ${evaluacion.puntuacion}/100 · ${
        clasificacion.categoria
          ? `categoría ${clasificacion.categoria} (${clasificacion.confianza})`
          : 'sin error'
      } · ${evaluacion.aprobado ? 'APROBADO' : 'FALLA'}`,
    );

    resultados.push({
      caso: { ...caso },
      resultado_esperado: caso.resultado_esperado,
      resultado,
      evaluacion,
      clasificacion,
    });
  }

  const resumen = resumir(resultados);
  const lineaBase = fs.existsSync(RUTA_LINEA_BASE)
    ? leerJson(RUTA_LINEA_BASE)
    : null;
  const comparacion = compararLineaBase(resumen, lineaBase, config.tolerancia);

  const informe = generarInforme({
    config,
    resultados,
    resumen,
    lineaBase,
    comparacion,
  });
  const { rutaMd, rutaJson } = escribirInforme(
    informe,
    JSON.stringify(
      { fecha: new Date().toISOString(), config: { ...config, tokenExplicito: undefined }, resumen, resultados },
      null,
      2,
    ),
  );

  console.log('\n──────── RESUMEN ────────');
  console.log(
    `Casos: ${resumen.total} · lista: ${resumen.totalLista} · aprobados (lista): ${resumen.aprobadosLista}${
      resumen.tasaAprobacion === null
        ? ''
        : ` · tasa: ${(resumen.tasaAprobacion * 100).toFixed(1)}%`
    }`,
  );
  console.log(
    `Cobertura media: ${
      resumen.coberturaMedia === null
        ? 'n/a'
        : `${(resumen.coberturaMedia * 100).toFixed(1)}%`
    } · fallos: ${resumen.fallos.length}`,
  );
  console.log(`Trinquete: ${comparacion.veredicto} — ${comparacion.exitoDetalle}`);
  console.log(`Informe: ${rutaMd}`);
  console.log(`Resultados: ${rutaJson}`);

  if (
    config.actualizarLineaBase &&
    resumen.totalLista > 0 &&
    comparacion.exito
  ) {
    fs.writeFileSync(
      RUTA_LINEA_BASE,
      JSON.stringify(
        {
          version: 1,
          fecha: new Date().toISOString(),
          casosLista: resumen.totalLista,
          tasaAprobacion: Number(resumen.tasaAprobacion.toFixed(4)),
          coberturaMedia: Number((resumen.coberturaMedia ?? 0).toFixed(4)),
          umbral: config.umbral,
          nota: 'Línea base actualizada por scripts/eval/corredor.mjs --actualizar-linea-base. Commitear este archivo para activar el trinquete en CI.',
        },
        null,
        2,
      ).concat('\n'),
      'utf8',
    );
    console.log(
      `[trinquete] Línea base actualizada (${resumen.totalLista} casos): commitea scripts/eval/linea-base.json.`,
    );
  } else if (config.actualizarLineaBase) {
    console.log(
      '[trinquete] No se actualiza la línea base: la corrida no fue exitosa o no hay casos «lista».',
    );
  }

  return comparacion.exito ? 0 : 1;
}

principal()
  .then((codigo) => process.exit(codigo))
  .catch((error) => {
    if (error?.name === 'AbortError') {
      console.error('[corrida] Tiempo de espera agotado llamando al API.');
    } else {
      console.error(`[corrida] Error: ${error?.message ?? error}`);
    }
    process.exit(2);
  });
