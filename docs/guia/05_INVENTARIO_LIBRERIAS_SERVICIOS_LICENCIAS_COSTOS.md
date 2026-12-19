# 05 · Inventario de librerías, servicios, licencias y costos

> Corte: **19 de diciembre de 2026** · `main@bd32af2`
> Fuentes: `package.json` y `package-lock.json` del repositorio; páginas públicas
> de precios de Vercel, Render y Supabase consultadas el 19/12/2026; documentación
> operativa interna.

---

## 1. Servicios externos

| Servicio | Función en AVEND | Cuenta / proyecto | Plan actual | Criticidad | Si cae |
| --- | --- | --- | --- | --- | --- |
| **Supabase** | PostgreSQL 17 + pgvector, Auth, Storage privado, RLS | Producción: `qwdjcuhbfbrpyqsglyrv` (`sa-east-1`). Origen: `blxrdotroysitfyehmqw` (`us-west-2`) | Free | Crítica | Sistema completo caído (sin login, sin datos, sin documentos) |
| **Vercel** | Frontend Next.js y BFF server-only, región `pdx1` | Proyecto web del cliente (`avend-asesor.vercel.app`) | Hobby | Crítica | No hay interfaz; el API sigue vivo pero sin puerta de entrada |
| **Render** | API NestJS, región Oregón | Servicio del cliente (`avend-asesor-api-bjge.onrender.com`) | Free (compute `free`, 512 MB) | Crítica | No hay chat, ingesta ni administración |
| **OpenRouter** | Gateway compatible OpenAI para embeddings y respuestas del RAG | Cuenta del cliente | Pago por consumo (sin suscripción) | Alta | El chat muestra aviso de límite de uso de IA; el resto del sistema sigue operativo |
| **GitHub Actions** | CI (`validate`, `pgTAP`) y calentamiento del API | Repositorio `AVEND2030/AvendAsesor` | Gratuito para repositorio público | Media | No bloquea producción, pero se pierde la validación automática |
| **GitHub** | Código fuente y revisiones | `AVEND2030/AvendAsesor` (público) | Gratuito | Alta | Sin despliegues automáticos ni historial remoto |
| **MinerU** | Sidecar local opcional para extracción enriquecida de PDF a Markdown | Solo entorno local (`scripts/mineru-sidecar.mjs`) | Herramienta local, no servicio | Baja | La ingesta usa la extracción estándar (`pdf-parse`) |
| **Tesseract (OCR)** | Reconocimiento de texto en PDF escaneados | Biblioteca embebida en la API (`tesseract.js` + datos `spa`) | Open source | Baja | Los PDFs escaneados no se pueden indexar |
| **SMTP** | Envío de correos de Auth (confirmación, recuperación) | **Personalizado desactivado** a la fecha de corte; solo remitente por defecto de Supabase | — | Media | Los correos salen desde el remitente de Supabase; falta configurar proveedor propio |

---

## 2. Librerías directas — `apps/web`

### 2.1 Producción

| Paquete | Versión | Licencia | Para qué |
| --- | --- | --- | --- |
| `next` | 16.4.5 | MIT | Framework App Router y BFF |
| `react` | 19.2.8 | MIT | Interfaz |
| `react-dom` | 19.2.8 | MIT | Renderizado DOM |
| `@supabase/supabase-js` | 2.112.2 | MIT | Cliente Supabase |
| `@supabase/ssr` | 0.12.4 | MIT | Sesión en cookies httpOnly |
| `zod` | 4.6.7 | MIT | Validación de datos |
| `docx` | 9.7.1 | MIT | Exportación a Word |
| `pdfkit` | 0.20.1 | MIT | Exportación a PDF |
| `fontkit` | 2.0.4 | MIT | Incrustación de fuentes en PDF |
| `@fontsource/noto-sans` | 5.3.0 | OFL-1.1 | Tipografía Noto Sans servida localmente |
| `@fontsource/noto-emoji` | 5.3.0 | OFL-1.1 | Emojis en el PDF/DOCX |

### 2.2 Desarrollo y pruebas

| Paquete | Versión | Licencia |
| --- | --- | --- |
| `typescript` | 5.9.3 | Apache-2.0 |
| `tailwindcss` | 4.3.5 | MIT |
| `@tailwindcss/postcss` | 4.3.5 | MIT |
| `eslint` | 10.16.0 | MIT |
| `eslint-config-next` | 16.4.5 | MIT |
| `vitest` | 4.1.10 | MIT |
| `@vitest/coverage-v8` | 4.1.10 | MIT |
| `jsdom` | 29.0.0 | MIT |
| `@testing-library/react` | 16.3.2 | MIT |
| `@testing-library/jest-dom` | 7.0.0 | MIT |
| `@testing-library/user-event` | 14.6.3 | MIT |
| `pdf-parse` | 2.4.5 | Apache-2.0 |
| `saxes` | 6.0.0 | ISC |
| `@types/node` | 20.19.43 | MIT |
| `@types/react` | 19.2.18 | MIT |
| `@types/react-dom` | 19.2.4 | MIT |
| `@types/pdfkit` | 17.6 | MIT |

> Nota: no hay librería de componentes externa (ni Radix ni shadcn/ui). Los
> componentes viven en `apps/web/src/components/ui`.

---

## 3. Librerías directas — `apps/api`

### 3.1 Producción

| Paquete | Versión | Licencia | Para qué |
| --- | --- | --- | --- |
| `@nestjs/common` | 11.1.28 | MIT | Framework |
| `@nestjs/core` | 11.1.28 | MIT | Núcleo Nest |
| `@nestjs/platform-express` | 11.1.28 | MIT | Adaptador HTTP (Express, con `multer` fijado a 2.5.0 por `overrides`) |
| `@nestjs/config` | 4.0.4 | MIT | Carga de entorno |
| `@nestjs/schedule` | 6.1.3 | MIT | Tareas programadas |
| `@nestjs/throttler` | 6.5.0 | MIT | Límite de peticiones |
| `@supabase/supabase-js` | 2.112.2 | MIT | Acceso a Supabase (service-role) |
| `openai` | 7.65.0 | Apache-2.0 | Cliente del gateway compatible OpenAI (OpenRouter) |
| `zod` | 4.6.7 | MIT | Validación de entorno |
| `class-validator` | 0.15.1 | MIT | Validación de DTO |
| `class-transformer` | 0.5.1 | MIT | Transformación de DTO |
| `reflect-metadata` | 0.2.2 | Apache-2.0 | Decoradores de Nest |
| `rxjs` | 7.8.2 | Apache-2.0 | Programación reactiva de Nest |
| `helmet` | 8.3.0 | MIT | Cabeceras de seguridad HTTP |
| `pdf-parse` | 2.4.5 | Apache-2.0 | Extracción de texto de PDF |
| `mammoth` | 1.12.3 | BSD-2-Clause | Extracción de DOCX |
| `word-extractor` | 1.0.4 | MIT | Extracción de DOC |
| `exceljs` | 4.4.0 | MIT | Lectura de XLSX |
| `tesseract.js` | 7.0.0 | Apache-2.0 | OCR de PDF escaneados |
| `@tesseract.js-data/spa` | 1.0.0 | MIT | Datos de idioma español para OCR |
| `js-tiktoken` | 1.0.21 | MIT | Conteo de tokens |

### 3.2 Desarrollo y pruebas

| Paquete | Versión | Licencia |
| --- | --- | --- |
| `typescript` | 5.9.3 | Apache-2.0 |
| `@nestjs/cli` | 11.0.24 | MIT |
| `@nestjs/schematics` | 11.1.0 | MIT |
| `@nestjs/testing` | 11.1.28 | MIT |
| `jest` | 30.4.2 | MIT |
| `ts-jest` | 29.4.12 | MIT |
| `supertest` | 7.2.2 | MIT |
| `ts-node` | 10.9.2 | MIT |
| `ts-loader` | 9.6.2 | MIT |
| `tsconfig-paths` | 4.2.0 | MIT |
| `source-map-support` | 0.5.21 | MIT |
| `eslint` | 10.16.0 | MIT |
| `@eslint/js` | 9.39.5 | MIT |
| `@eslint/eslintrc` | 3.3.6 | MIT |
| `typescript-eslint` | 8.66.0 | MIT |
| `eslint-config-prettier` | 10.1.8 | MIT |
| `eslint-plugin-prettier` | 5.5.6 | MIT |
| `prettier` | 3.9.6 | MIT |
| `globals` | 17.9.0 | MIT |
| `@types/node` | 24.13.3 | MIT |
| `@types/express` | 5.0.6 | MIT |
| `@types/jest` | 30.0.0 | MIT |
| `@types/multer` | 2.2.0 | MIT |
| `@types/supertest` | 7.2.1 | MIT |

`packages/shared` (`@avend/shared`) no declara dependencias externas.

---

## 4. Licencias del árbol completo

`package-lock.json` (lockfile v3) contiene **1.295 paquetes de terceros**.
1.291 declaran licencia en el lockfile y 4 no la declaran (`buffers`, `busboy`,
`png-js`, `streamsearch`); su archivo `LICENSE` o su registro npm indica **MIT** en
los cuatro.

| Licencia declarada | Paquetes |
| --- | --- |
| MIT | 1.034 |
| ISC | 71 |
| Apache-2.0 | 70 |
| BSD-2-Clause | 29 |
| BSD-3-Clause | 24 |
| BlueOak-1.0.0 | 16 |
| MPL-2.0 | 13 |
| LGPL-3.0-or-later | 10 |
| Apache-2.0 AND LGPL-3.0-or-later | 3 |
| Unlicense | 3 |
| MIT-0 | 2 |
| OFL-1.1 | 2 |
| 0BSD | 2 |
| MIT/X11 | 2 |
| CC0-1.0 | 2 |
| (MIT OR CC0-1.0) | 2 |
| Apache-2.0 AND LGPL-3.0-or-later AND MIT | 1 |
| Python-2.0 | 1 |
| CC-BY-4.0 | 1 |
| BSD | 1 |
| (MIT OR GPL-3.0-or-later) | 1 |
| (MIT AND Zlib) | 1 |
| Sin campo en lockfile (MIT según paquete) | 4 |

### 4.1 Lectura para el cumplimiento

- **Permisivas (MIT, ISC, Apache-2.0, BSD, 0BSD, MIT-0, Unlicense, CC0):** ~99 % del
  árbol. El requisito práctico es conservar avisos de copyright y licencia al
  redistribuir; Apache-2.0 añade una concesión explícita de patentes.
- **MPL-2.0 (13):** copyleft débil por archivo; *lightningcss* y *axe-core*. Se usan
  en build o pruebas. Obligación: publicar el código fuente de los archivos de esos
  paquetes si se modifican; no se modificaron.
- **LGPL-3.0-or-later (14 combinaciones):** provienen de los binarios ya compilados
  de `sharp` (`@img/sharp-*`), recolectados como dependencia opcional de Next.js
  para optimización de imágenes. No se modifican ni se enlazan contra código
  propio; el uso es enlazado dinámico. Riesgo bajo mientras no se modifiquen.
- **LGPL/GPL (1):** `jszip` declara `(MIT OR GPL-3.0-or-later)` — se elige la
  opción MIT.
- **BlueOak-1.0.0 (16):** licencia permisiva tipo MIT modernizada.
- **OFL-1.1 (2):** fuentes tipográficas; obligaciones sobre renombrado si se
  modifican fuentes.
- **CC-BY-4.0 (1):** `caniuse-lite` (datos de compatibilidad) — atribución.
- **Python-2.0 (1):** `argparse` (transitiva, solo desarrollo).

### 4.2 Código propio

El repositorio **no incluye archivo `LICENSE`**. `apps/api` declara
`"license": "UNLICENSED"`; `apps/web` y `packages/shared` no declaran campo de
licencia. Es decir, el código del producto es propietario: corresponde al titular
definir y publicar una licencia si quiere abrirlo o licenciarlo.

---

## 5. Proveedor de IA (OpenRouter)

- **No tiene licencia** (es un servicio, no software con licencia de uso).
- **No tiene suscripción fija:** se paga por consumo de tokens (`input`, `output`
  y, en algunos modelos, tokens de razonamiento).
- Según indicación del Product Owner, en el estado actual **no hay licencia ni
  costo asociado** al servicio.
- Los modelos efectivos se configuran por variable de entorno y pueden cambiar
  sin tocar código. Cambiar el modelo de embeddings invalida los vectores
  almacenados (1536 dimensiones fijas).
- Riesgo operativo registrado: cuando el saldo o el tope de la clave se agotan, el
  chat muestra `CHAT_AI_UNAVAILABLE`. El tope de la clave debe quedar **por encima**
  del saldo previsto y con alerta al 70 %.

---

## 6. Costos

### 6.1 Costo actual (planes observados)

| Servicio | Plan | Costo fijo mensual |
| --- | --- | --- |
| Supabase | Free | 0 USD |
| Vercel | Hobby | 0 USD |
| Render | Free (`free` compute, 512 MB, duerme) | 0 USD |
| GitHub / Actions | Repositorio público | 0 USD |
| OpenRouter | Pago por consumo | Variable; sin licencia ni suscripción según el PO |

**Costo fijo de infraestructura hoy: 0 USD/mes.** El costo variable se concentra
en el consumo de IA y en posibles excesos de cuotas (tráfico de Render, egress de
Supabase, descargas de Vercel).

### 6.2 Precios públicos de referencia (consultados el 19/12/2026)

> Los precios cambian con frecuencia y no incluyen impuestos. Valen como
> referencia de planificación, no como cotización.

| Proveedor | Plan | Precio público | Qué incluye (resumen) |
| --- | --- | --- | --- |
| Vercel | Hobby | $0 | 1 M peticiones CDN/mes, 100 GB transferencia, 1 M invocaciones, 4 h CPU activa |
| Vercel | Pro | $20/mes por asiento de desarrollador | Equipo, más cuota y conexión con soporte; Hobby no está pensado para uso comercial |
| Render | Hobby (workspace) | $0 | 25 servicios, 5 GB tráfico/mes (luego $0,15/GB), 500 min de build |
| Render | Compute Free | $0 | 512 MB RAM, se duerme por inactividad |
| Render | Compute 0.5 CPU / 512 MB | $7/mes | Servicio siempre disponible, sin suspensión por inactividad |
| Render | Pro (workspace) | $25/mes | +20 GB tráfico incluido, builds más largos, más retención |
| Supabase | Free | $0 | 500 MB base, 1 GB Storage, 5 GB egress, 50.000 MAU, **se pausa tras 1 semana** sin actividad, **sin backups** |
| Supabase | Pro | desde $25/mes | 8 GB disco, 100 GB Storage, 250 GB egress, backups diarios 7 días, sin pausa |
| Supabase | PITR (add-on) | $100/mes por 7 días de retención | Recuperación a un punto en el tiempo |
| OpenRouter | Consumo | por token, según modelo | — |

### 6.3 Escenarios

| Escenario | Composición | Estimación mensual |
| --- | --- | --- |
| **Actual** | Todo en planes gratuitos | **0 USD fijo** + consumo de IA |
| **Prod estable sin pausa** (recomendado para comercializar) | Vercel Pro $20 + Render Pro $25 + compute $7 + Supabase Pro $25 | **≈ 77 USD/mes** + consumo de IA |
| **Con PITR** | Lo anterior + add-on PITR de Supabase $100 | **≈ 177 USD/mes** + consumo de IA |

Los importes son aritmética de los precios de lista citados arriba; no incluyen
impuestos, dominios propios, correo transaccional ni un eventual plan pago de
OpenRouter.

### 6.4 Riesgos de costo y límites que primero se alcanzan

| Límite | Plan | Efecto al superarlo |
| --- | --- | --- |
| 500 MB de base de datos | Supabase Free | No se pueden cargar normas nuevas |
| 1 GB de Storage | Supabase Free | No se pueden subir más PDFs |
| 5 GB de egress | Supabase Free | Se bloquea la salida hasta el mes siguiente |
| Pausa tras 1 semana sin actividad | Supabase Free | Sistema completo inaccesible |
| Tráfico de 5 GB/mes | Render Hobby | Facturación a $0,15/GB o limitación |
| 500 minutos de build | Render Hobby | Facturación a $5 por 1.000 minutos |
| 1 M de invocaciones / 100 GB | Vercel Hobby | Se acaba el servicio; Hobby no compra extra |
| Saldo / tope de la clave de IA | OpenRouter | Chat sin respuestas (`CHAT_AI_UNAVAILABLE`) |

---

## 7. Cómo mantener este inventario

1. **Dependencias:** las versiones y licencias cambian con cada PR de dependencias.
   Regenerar las tablas leyendo `package-lock.json` (campo `license` de cada
   entrada de `packages`) y los `package.json` de cada workspace.
2. **Servicios:** actualizar la tabla del punto 1 cuando se contrate, cambie o
   retire un proveedor.
3. **Costos:** volver a consultar las páginas públicas de precios y el panel de
   cada proveedor; anotar la fecha de consulta.
4. **Modelos de IA:** documentar en el panel de Render los modelos efectivos antes
   de cualquier transferencia o cambio; no depender de los valores por defecto del
   código.

---

## 8. Fuentes

- `package.json`, `apps/web/package.json`, `apps/api/package.json`,
  `packages/shared/package.json`, `package-lock.json`.
- `apps/api/src/config/ai-gateway.ts`, `environment.validation.ts`.
- `docs/info/03_INFRAESTRUCTURA_VERCEL_RENDER_SUPABASE.md`.
- `docs/transferencia/CIERRE_PARCIAL_20261215.md`.
- Páginas públicas: `https://vercel.com/pricing`, `https://render.com/pricing`,
  `https://supabase.com/pricing` (consultadas el 19/12/2026).
- Indicación del Product Owner sobre OpenRouter: sin licencia ni costo.
