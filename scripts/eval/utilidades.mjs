/**
 * Utilidades compartidas del harness de evaluación RAG — AVEND ASESOR.
 *
 * Sin dependencias externas: Node.js puro (ESM), como el resto de scripts/
 * del repositorio.
 */

import fs from 'node:fs';

/** Minúsculas, sin diacríticos y con espacios colapsados. */
export function normalizar(texto) {
  if (typeof texto !== 'string') return '';
  return texto
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Palabras con contenido de un texto: alfabéticas de 4+ letras o números. */
export function palabrasDe(texto) {
  return normalizar(texto)
    .split(/[^a-z0-9]+/u)
    .filter((palabra) =>
      /^\d+$/.test(palabra) ? palabra.length >= 1 : palabra.length >= 4,
    )
    .filter((palabra) => palabra !== 'n');
}

/** Secuencias de dígitos con 3+ caracteres (números de norma, de año…). */
export function extraerNumeros(texto) {
  return normalizar(texto).match(/\d{3,}/g) ?? [];
}

/** ¿El token aparece como palabra completa dentro del texto normalizado? */
export function contienePalabra(textoNormalizado, palabra) {
  return new RegExp(`(?<![a-z0-9])${palabra}(?![a-z0-9])`).test(
    textoNormalizado,
  );
}

/** Texto recortado con elipsis, para extractos de informe. */
export function recortar(texto, limite = 280) {
  const limpio = (texto ?? '').replace(/\s+/g, ' ').trim();
  if (limpio.length <= limite) return limpio;
  return `${limpio.slice(0, limite - 1)}…`;
}

/** Marca de tiempo para nombres de archivo: YYYYMMDD-HHMMSS. */
export function marcaTiempo() {
  const ahora = new Date();
  const dos = (valor) => String(valor).padStart(2, '0');
  return (
    `${ahora.getFullYear()}${dos(ahora.getMonth() + 1)}${dos(ahora.getDate())}` +
    `-${dos(ahora.getHours())}${dos(ahora.getMinutes())}${dos(ahora.getSeconds())}`
  );
}

/** Fecha ISO legible para informes. */
export function fechaLegible() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

/** Lee un JSON de disco; lanza con mensaje claro si no se puede. */
export function leerJson(ruta) {
  let contenido;
  try {
    contenido = fs.readFileSync(ruta, 'utf8');
  } catch (error) {
    throw new Error(`No se pudo leer ${ruta}: ${error.message}`);
  }
  try {
    return JSON.parse(contenido);
  } catch (error) {
    throw new Error(`JSON inválido en ${ruta}: ${error.message}`);
  }
}
