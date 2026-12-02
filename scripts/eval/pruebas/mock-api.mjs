#!/usr/bin/env node
/**
 * API simulada del contrato SSE de /chat/stream — AVEND ASESOR.
 *
 * Permite probar el corredor y la clasificación SIN consumir saldo del
 * proveedor ni tocar producción. Implementa el mismo contrato que
 * apps/api/src/chat/chat.controller.ts:
 *
 *   GET  /health
 *   POST /chat/stream   Authorization: Bearer <cualquier valor>
 *                       { question, conversationId? }
 *                       → text/event-stream con eventos:
 *                         conversation, sources, token, clarification,
 *                         no_evidence, conversational, done, error
 *
 * Escenarios por palabra clave en la pregunta (normalizada, sin acentos):
 *   "arroz"/"chaufa"   → conversacional (fuera de ámbito)
 *   "cuanto gana"      → aclaración salarial (panorama)
 *   "derechos"/"29944" → abstención del módulo legal
 *   "999-2099"         → abstención por referencia inexistente
 *   "throttle"         → un 429 en el primer intento, normal en el reintento
 *   "sin saldo"        → HTTP 403 del proveedor
 *   "error"            → evento error (CHAT_STREAM_FAILED)
 *   resto              → respuesta sustantiva con tabla de fuentes y cita [1]
 *
 * Uso: node scripts/eval/pruebas/mock-api.mjs [--puerto 3100]
 */

import http from 'node:http';
import { randomUUID } from 'node:crypto';

const PUERTO = Number(process.argv.at(-1)) || 3100;

function normalizar(texto) {
  return (texto ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

const FUENTES_BASE = [
  {
    documentTitle: 'Ley N.º 29944 — Ley de Reforma Magisterial',
    resolutionNumber: '29944',
    documentType: 'Ley',
    articleReference: null,
    numeralReference: null,
    pageStart: 12,
    pageEnd: 13,
    rank: 1,
    relevanceScore: 0.78,
  },
  {
    documentTitle: 'Reglamento D. S. N.º 004-2013-ED',
    resolutionNumber: '004-2013-ED',
    documentType: 'Decreto Supremo',
    articleReference: 'art. 43',
    numeralReference: null,
    pageStart: 30,
    pageEnd: 31,
    rank: 2,
    relevanceScore: 0.63,
  },
];

function responderSse(respuesta, eventos) {
  respuesta.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  for (const evento of eventos) {
    respuesta.write(`event: ${evento.tipo}\ndata: ${JSON.stringify(evento.datos)}\n\n`);
  }
  respuesta.end();
}

function eventosRespuestaSustantiva(pregunta, conversationId) {
  const esSalarial = /remuneracion|sueldo|salario|escala/.test(normalizar(pregunta));
  const texto = esSalarial
    ? 'La remuneración se presenta como tabla con su importe, jornada y escala, citando la fuente del monto [1]. Los importes corresponden a la condición declarada en la consulta [1].'
    : 'La norma aplicable establece los requisitos y condiciones correspondientes, con la cita correspondiente [1]. El detalle figura en el documento citado [1].';
  return [
    { tipo: 'conversation', datos: { conversationId, moduleId: null, startedNewConversation: true, userMessageId: randomUUID() } },
    { tipo: 'sources', datos: { sources: FUENTES_BASE } },
    { tipo: 'token', datos: { text: texto } },
    { tipo: 'done', datos: { conversationId, inReplyToMessageId: randomUUID(), messageId: randomUUID(), provider: 'openai' } },
  ];
}

const servidor = http.createServer((peticion, respuesta) => {
  if (peticion.method === 'GET' && peticion.url === '/health') {
    respuesta.writeHead(200, { 'Content-Type': 'application/json' });
    respuesta.end(JSON.stringify({ status: 'ok' }));
    return;
  }

  if (peticion.method !== 'POST' || !peticion.url.includes('/chat/stream')) {
    respuesta.writeHead(404, { 'Content-Type': 'application/json' });
    respuesta.end(JSON.stringify({ message: 'Not found' }));
    return;
  }

  if (!peticion.headers.authorization) {
    respuesta.writeHead(401, { 'Content-Type': 'application/json' });
    respuesta.end(JSON.stringify({ message: 'Unauthorized' }));
    return;
  }

  let cuerpo = '';
  peticion.on('data', (fragmento) => {
    cuerpo += fragmento;
  });
  peticion.on('end', () => {
    let pregunta = '';
    let conversationId = null;
    try {
      const datos = JSON.parse(cuerpo);
      pregunta = datos.question ?? '';
      conversationId = datos.conversationId ?? null;
    } catch {
      respuesta.writeHead(400, { 'Content-Type': 'application/json' });
      respuesta.end(JSON.stringify({ message: 'Bad request' }));
      return;
    }
    const texto = normalizar(pregunta);
    const idConversacion = conversationId ?? randomUUID();

    if (texto.includes('sin saldo')) {
      respuesta.writeHead(403, { 'Content-Type': 'application/json' });
      respuesta.end(JSON.stringify({ code: 'KEY_LIMIT_EXCEEDED' }));
      return;
    }
    if (texto.includes('throttle') && !globalThis.reintentado) {
      globalThis.reintentado = true;
      respuesta.writeHead(429, { 'Content-Type': 'application/json' });
      respuesta.end(JSON.stringify({ message: 'Too many requests' }));
      return;
    }
    globalThis.reintentado = false;

    if (texto.includes('error')) {
      responderSse(respuesta, [
        { tipo: 'conversation', datos: { conversationId: idConversacion, moduleId: null, startedNewConversation: true, userMessageId: randomUUID() } },
        { tipo: 'error', datos: { code: 'CHAT_STREAM_FAILED' } },
      ]);
      return;
    }
    if (texto.includes('arroz') || texto.includes('chaufa')) {
      responderSse(respuesta, [
        { tipo: 'conversacional', datos: { message: 'Puedo orientarte en consultas administrativas y normativas del ámbito educativo peruano. ¿En qué trámite o proceso te puedo ayudar?' } },
      ]);
      return;
    }
    if (texto.includes('cuanto gana')) {
      responderSse(respuesta, [
        { tipo: 'conversation', datos: { conversationId: idConversacion, moduleId: null, startedNewConversation: !conversationId, userMessageId: randomUUID() } },
        { tipo: 'clarification', datos: { message: 'Puedo darte el panorama de la remuneración docente con las condiciones que cambian la cifra. La búsqueda encontró información relacionada con los temas de remuneraciones. Para afinar tu caso, ¿tu consulta es del sector público o privado?', modules: [] } },
        { tipo: 'done', datos: { conversationId: idConversacion, inReplyToMessageId: randomUUID(), messageId: randomUUID(), provider: 'rule' } },
      ]);
      return;
    }
    if (texto.includes('derechos') || texto.includes('29944')) {
      responderSse(respuesta, [
        { tipo: 'conversation', datos: { conversationId: idConversacion, moduleId: null, startedNewConversation: !conversationId, userMessageId: randomUUID() } },
        { tipo: 'no_evidence', datos: { message: 'No encontré en el corpus el texto de la Ley N.º 29944 (Ley de Reforma Magisterial) ni el de su Reglamento, aprobado por D. S. N.º 004-2013-ED. Sin ese texto no puedo enumerar los derechos ni los deberes de los docentes ni citar sus artículos.' } },
        { tipo: 'done', datos: { conversationId: idConversacion, inReplyToMessageId: randomUUID(), messageId: randomUUID(), provider: 'rule' } },
      ]);
      return;
    }
    if (texto.includes('999-2099')) {
      responderSse(respuesta, [
        { tipo: 'conversation', datos: { conversationId: idConversacion, moduleId: null, startedNewConversation: !conversationId, userMessageId: randomUUID() } },
        { tipo: 'no_evidence', datos: { message: 'No encontré evidencia disponible y aprobada de Resolución Ministerial 999-2099-MINEDU. Para no atribuirle contenido de otra norma, no usaré documentos parecidos como sustituto.' } },
        { tipo: 'done', datos: { conversationId: idConversacion, inReplyToMessageId: randomUUID(), messageId: randomUUID(), provider: 'rule' } },
      ]);
      return;
    }

    responderSse(respuesta, eventosRespuestaSustantiva(pregunta, idConversacion));
  });
});

servidor.listen(PUERTO, () => {
  console.log(`[mock] API simulada en http://localhost:${PUERTO}`);
  console.log('[mock] Palabras clave: arroz · cuanto gana · derechos · 999-2099 · throttle · sin saldo · error · resto → respuesta con cita');
});
