# 01 · Arquitectura

> Estado documentado: `main@bd32af2` · 19 de diciembre de 2026
> Documento hermano de [02_INSTALACION.md](02_INSTALACION.md) y
> [03_DESPLIEGUE.md](03_DESPLIEGUE.md).

---

## 1. Propósito y límites del sistema

AVEND ASESOR responde consultas **administrativas** de docentes peruanos usando
exclusivamente **normas oficiales cargadas y aprobadas** por un administrador.

Tres reglas de producto condicionan toda la arquitectura:

1. **Solo evidencia.** Ninguna respuesta normativa se genera sin fragmentos
   recuperados del corpus aprobado. Sin evidencia, el asistente se abstiene.
2. **Trazabilidad.** Toda respuesta cita documento, versión y página o sección, y
   la fuente puede abrirse o descargarse.
3. **Curaduría humana.** Cuando una pregunta queda sin respuesta o con evidencia
   insuficiente, se registra como caso de consulta para que un administrador o
   auditor la revise y, si corresponde, incorpore la norma faltante.

No es un chatbot generalista: la conversación social está acotada y la
generación libre sin respaldo está bloqueada por diseño.

---

## 2. Stack tecnológico

### 2.1 Monorepo

| Pieza | Valor |
| --- | --- |
| Gestor | npm workspaces (`apps/*`, `packages/*`) |
| Node.js | `>=24.22.2 <25` (`.nvmrc`: `24.22.2`) |
| npm | `>=11.16.0 <12` |
| Lenguaje | TypeScript `5.9.3` |
| Paquete compartido | `packages/shared` (`@avend/shared`): tipos y contratos entre API y web |

### 2.2 Backend — `apps/api`

| Pieza | Tecnología |
| --- | --- |
| Framework | NestJS `11.1.28` (`common`, `core`, `platform-express`, `config`, `schedule`, `throttler`) |
| Acceso a datos | `@supabase/supabase-js` `2.112.2` con `service-role key` **solo en servidor** |
| Autenticación | Supabase Auth; JWT Bearer validado en cada petición |
| Validación | `class-validator` `0.15.1`, `class-transformer` `0.5.1`, Zod `4.6.7` para el entorno |
| IA | SDK `openai` `7.65.0` contra gateway compatible OpenAI (OpenRouter por defecto) |
| Ingesta documental | `pdf-parse`, `mammoth` (DOCX), `word-extractor` (DOC), `exceljs` (XLSX), `tesseract.js` + `@tesseract.js-data/spa` (OCR), sidecar opcional MinerU |
| Tokens | `js-tiktoken` `1.0.21` |
| Seguridad HTTP | `helmet` `8.3.0`, `@nestjs/throttler` `6.5.0` |
| Pruebas | Jest `30.4.2`, Supertest `7.2.2`, `ts-jest` |

Módulos de dominio en `apps/api/src` (20 carpetas):

```
administration · auth · authorization · chat · config · consultation-cases
documents · health · ingestion · learning · module-permissions · modules
operations · rag · rag-admin · supabase · throttling · types
user-administration · users
```

### 2.3 Frontend — `apps/web`

| Pieza | Tecnología |
| --- | --- |
| Framework | Next.js `16.4.5` (App Router) |
| UI | React `19.2.8` + React DOM `19.2.8` |
| Estilos | Tailwind CSS `4.3.5` + `@tailwindcss/postcss` |
| Componentes | Propios en `apps/web/src/components/ui` (no hay Radix ni shadcn/ui instalados) |
| Tipografías | `next/font` (Geist, Geist Mono) y `@fontsource/noto-sans`, `@fontsource/noto-emoji` |
| Sesión | `@supabase/ssr` `0.12.4` + `@supabase/supabase-js` `2.112.2` (cookies httpOnly) |
| Validación | Zod `4.6.7` |
| Exportación de documentos | `docx` (Word), `pdfkit` + `fontkit` (PDF), `pdf-parse`, `saxes` |
| Pruebas | Vitest `4.1.10`, Testing Library, jsdom `29.0.0` |
| Despliegue | Vercel, región `pdx1` (`apps/web/vercel.json`) |

### 2.4 Datos e infraestructura

| Pieza | Valor |
| --- | --- |
| Base de datos | Supabase PostgreSQL 17, extensión `pgvector`; vectores `vector(1536)` |
| Auth | Supabase Auth (correo y contraseña) |
| Archivos | Supabase Storage privado, dos buckets: `normative-documents` y `consultation-case-attachments` |
| Cómputo web | Vercel, región `pdx1` |
| Cómputo API | Render, región Oregón, plan gratuito |
| CI/CD | GitHub Actions (`.github/workflows/ci.yml`, `keep-api-warm.yml`) |
| Proveedor de IA | OpenRouter (`https://openrouter.ai/api/v1`) |

Versiones exactas de todas las dependencias directas y sus licencias:
[05_INVENTARIO_LIBRERIAS_SERVICIOS_LICENCIAS_COSTOS.md](05_INVENTARIO_LIBRERIAS_SERVICIOS_LICENCIAS_COSTOS.md).

---

## 3. Arquitectura de capas

```
┌──────────────────────────────────────────────────────────────────────┐
│ Navegador                                                            │
│  · React (Next.js App Router)                                        │
│  · sesión Supabase en cookies httpOnly                               │
└───────────────┬──────────────────────────────────────────────────────┘
                │ HTTPS
┌───────────────▼──────────────────────────────────────────────────────┐
│ apps/web — Next.js en Vercel (región pdx1)                           │
│  · páginas y componentes (docente + administración)                  │
│  · BFF server-only: apps/web/src/app/api/**/route.ts                 │
│    - adjunta el token de sesión y llama al API                       │
│    - nunca expone la service-role key ni la URL interna del backend  │
│  · streaming de chat y exportación de documentos                     │
└───────────────┬──────────────────────────────────────────────────────┘
                │ HTTPS + Bearer JWT (excepto subida directa de PDF)
┌───────────────▼──────────────────────────────────────────────────────┐
│ apps/api — NestJS en Render (Oregón, plan gratuito)                  │
│  · guardas: JWT Supabase + autorización por rol/módulo/ámbito        │
│  · módulos de dominio: chat, rag, ingestion, documents, modules,     │
│    consultation-cases, operations, administration, users…           │
│  · validación de entorno con Zod al arrancar                         │
│  · worker de ingesta embebido en el mismo proceso                    │
└───────┬───────────────────────────────────────────┬──────────────────┘
        │ PostgREST / Storage API (service-role)    │ HTTPS
┌───────▼───────────────────────────────────┐  ┌────▼───────────────────┐
│ Supabase (PostgreSQL + pgvector + Auth +  │  │ OpenRouter             │
│ Storage privado)                          │  │  · embeddings 1536 d   │
│  · 31 tablas de dominio con RLS           │  │  · respuestas y resumen│
│  · 86 migraciones versionadas             │  │  · modelo de respaldo  │
│  · funciones SQL en public y private      │  └────────────────────────┘
└───────────────────────────────────────────┘
```

### 3.1 Decisiones que no deben romperse

1. La `service-role key` **nunca** llega al navegador ni a Vercel.
2. El BFF es la única puerta administrativa: el navegador no llama al API para
   operaciones de administración. La excepción es el **transporte directo de
   archivos grandes al API**, porque Vercel Hobby corta cuerpos de petición de
   unos 4,5 MB; el API revalida token, rol y contenido de ese archivo igual que
   en cualquier otra ruta.
3. La generación se hace **solo con evidencia recuperada**; sin evidencia se
   responde con abstención.
4. `/health` (proceso vivo) está separado de `/health/ready` (dependencias:
   base de datos y proveedor de IA). El chequeo de despliegue de Render apunta a
   `/health` (ADR-0040), para que un proveedor de IA sin saldo no tumbe el
   despliegue.
5. La validación de entorno falla cerrada: una variable obligatoria vacía o un
   opcional presente pero vacío **impiden el arranque** (Zod).
6. `WEB_ORIGIN` se valida exacto: HTTPS en producción, sin barra final ni ruta.

---

## 4. Estructura del repositorio

```
AvendAsesor/
├─ package.json                 workspaces, scripts raíz, engines
├─ package-lock.json            1.295 paquetes de terceros
├─ .nvmrc                       Node 24.22.2
├─ .env.example                 inventario de nombres de variables
├─ apps/
│  ├─ api/                      NestJS
│  │  ├─ src/                   20 módulos de dominio
│  │  ├─ test/                  e2e (Jest + Supertest) y aceptación
│  │  └─ .env.example
│  └─ web/                      Next.js
│     ├─ src/app/               rutas App Router + BFF /api/*
│     ├─ src/components/ui/     componentes propios
│     ├─ vercel.json            región pdx1
│     └─ .env.example
├─ packages/shared/             @avend/shared
├─ supabase/
│  ├─ config.toml               configuración del Supabase local (puertos 553xx)
│  ├─ migrations/               86 migraciones SQL
│  └─ tests/database/           39 suites pgTAP
├─ scripts/                     respaldo, reindexado, datos demo, sidecar MinerU
└─ .github/workflows/           ci.yml, keep-api-warm.yml
```

---

## 5. Backend (`apps/api`)

### 5.1 Superficie HTTP

Controladores y prefijos reales (extraídos de `@Controller(...)`):

| Módulo | Prefijo | Responsabilidad |
| --- | --- | --- |
| `health` | `/health` | `GET /health` (vivo) y `GET /health/ready` (dependencias) |
| `chat` | `/chat` | módulos, novedades, conversaciones, descarga de fuentes, `POST /chat/stream` |
| `rag` | `/rag` | relaciones entre documentos |
| `rag-admin` | `/admin/rag/readiness`, `/admin/rag/faq-memory` | disponibilidad del RAG y memoria FAQ |
| `documents` | `/admin/documents` | alta, versiones, módulos, estado, reintento de ingesta, borrado |
| `modules` | `/admin/modules` | CRUD de módulos y estado |
| `module-permissions` | `/admin/module-permissions` | permisos por módulo |
| `user-administration` | `/admin/users` | usuarios, importación, exportación, cambios de acceso |
| `administration` | `/admin` | panel (`dashboard`, `access`, `system`) |
| `consultation-cases` | `/consultation-cases`, `/admin/consultation-cases` | casos, adjuntos, sugerencias, paneles |
| `operations` | `/admin/operations` | métricas y preguntas sin respuesta |

Autenticación: todas las rutas salvo `/health` y `/health/ready` exigen
`Authorization: Bearer <JWT de Supabase>`. El token se valida contra Supabase y
se resuelve el contexto de acceso del usuario (rol, módulos, ámbito).

### 5.2 Configuración del gateway de IA

Archivo: `apps/api/src/config/ai-gateway.ts`.

- Si existen ambas claves, **OpenRouter prevalece**. Base por defecto:
  `https://openrouter.ai/api/v1`.
- La dimensión del vector es una constante de código: `RAG_EMBEDDING_DIMENSIONS = 1536`.
  No es configurable: cambiarla obliga a reindexar todo el corpus.
- Llamadas interactivas (las que hacen esperar a una persona en el chat) usan
  límites propios de reintentos y tiempo de espera, para no retener la consulta
  varios minutos si el proveedor no responde; la indexación por lote conserva los
  límites del SDK y su plazo total lo gobierna el servicio de ingesta.

Modelos: los valores por defecto **en código** son `text-embedding-3-small` para
embeddings y `gpt-4o-mini` para respuestas. Los modelos efectivos de producción
se fijan con variables de entorno (`RAG_EMBEDDING_MODEL`, `RAG_ANSWER_MODEL`,
`RAG_ANSWER_FALLBACK_MODEL`, `RAG_ADVISORY_MODEL`,
`RAG_ADVISORY_FALLBACK_MODEL`, `RAG_SUMMARY_MODEL`). Los valores efectivos del
despliegue actual **por confirmar en el panel de Render**; la documentación
interna del 30/11/2026 registró `qwen/qwen4-max` como principal y
`openai/gpt-6.2-sol` como respaldo.

### 5.3 Parámetros de recuperación (valores por defecto del código)

| Variable | Valor por defecto | Efecto |
| --- | --- | --- |
| `RAG_INGESTION_WORKER_ENABLED` | `false` | Activa el worker de ingesta en el proceso de la API |
| `RAG_INGESTION_LEASE_SECONDS` | `300` | Tiempo de reserva de un trabajo de ingesta |
| `RAG_MATCH_THRESHOLD` | `0.5` | Similitud mínima para considerar un fragmento |
| `RAG_MATCH_COUNT` | `5` | Fragmentos recuperados por consulta |
| `RAG_CONTEXTUAL_RETRY_ENABLED` | `true` | Reintento contextualización previo |
| `RAG_MINERU_SIDECAR_ENABLED` | `true` | Uso del sidecar MinerU si está disponible |
| `CHAT_HISTORY_LIMIT` | `20` | Mensajes de historial considerados |

La consigna del repositorio es **no cambiar estos valores en producción** sin un
plan de medición.

### 5.4 Validación de entorno

`apps/api/src/config/environment.validation.ts` valida al arrancar, con Zod:

- Obligatorias: `NODE_ENV`, `PORT`, `WEB_ORIGIN`, `SUPABASE_URL`,
  `SUPABASE_SERVICE_ROLE_KEY`.
- Opcionales: gateway (`OPENROUTER_API_KEY`, `OPENAI_API_KEY`,
  `AI_GATEWAY_BASE_URL`), modelos RAG, parámetros de ingesta y
  `FAQ_MEMORY_FINGERPRINT_SECRET` (mínimo 32 caracteres si se usa memoria FAQ).

Un opcional **descomentado pero vacío** invalida el arranque: descomentar solo al
asignar valor.

### 5.5 Seguridad de la API

- `helmet` con cabeceras de seguridad HTTP (`application.factory.ts`).
- CORS restringido a `WEB_ORIGIN` exacto.
- Guardas por controlador: `ThrottlerGuard` (frecuencia), `AuthorizationGuard`
  (JWT de Supabase y contexto de acceso), `RolesGuard` (rol) y `FeaturesGuard`
  (módulos habilitados, en documentos y módulos). Solo `HealthController` queda
  sin guardas.
- Validación de DTO con `class-validator` (`whitelist`/transformación).
- Las tablas de `public` tienen RLS activo y los privilegios de `anon` y
  `authenticated` están revocados: la API accede con `service_role` desde el
  servidor, y las RPC de dominio se invocan con `SECURITY DEFINER`.

---

## 6. Frontend (`apps/web`)

### 6.1 Rutas de página (`apps/web/src/app`)

| Ruta | Acceso | Uso |
| --- | --- | --- |
| `/` | público | presentación / entrada |
| `/auth/sign-in`, `/auth/sign-up`, `/auth/forgot-password`, `/auth/update-password`, `/auth/confirmed`, `/auth/code-error` | público | registro, ingreso y recuperación |
| `/chat`, `/chat/[conversationId]`, `/chat/[conversationId]/orientacion/[messageId]` | docente | asistente, historial de conversación y vista de orientación |
| `/(teacher)/guide`, `/(teacher)/history`, `/(teacher)/profile` | docente | guía, historial y perfil |
| `/admin`, `/admin/documents`, `/admin/documents/[id]`, `/admin/modules`, `/admin/modules/[moduleId]`, `/admin/operations`, `/admin/operations/[caseId]`, `/admin/operations/grupos/*`, `/admin/users` | administración | catálogo, módulos, operaciones y usuarios |
| `/access-denied` | público | sin permiso |

### 6.2 BFF server-only (`apps/web/src/app/api`)

| Ruta | Función |
| --- | --- |
| `/api/chat/stream` | proxy del streaming de chat hacia el API |
| `/api/chat/sources/[sourceId]/download` | descarga firmada de fuente citada |
| `/api/chat/catalog/documents/[versionId]/download` | descarga de versión del catálogo |
| `/api/chat/modules/[moduleId]/overview` | resumen de módulo |
| `/api/chat/conversations/[conversationId]/messages/[messageId]/orientacion/[format]` | exportación de orientación (DOCX/PDF) |
| `/api/admin/documents/[id]/access` | acceso a documento |
| `/api/admin/consultation-cases/[caseId]/attachments/[attachmentId]/download` | descarga de adjunto de caso |
| `/api/admin/users/export` | exportación de usuarios |
| `/api/consultation-feedback/reports` | reporte de respuesta |
| `/api/consultation-feedback/suggestions` | sugerencia de mejora |

### 6.3 Autenticación en el frontend

`@supabase/ssr` guarda la sesión en cookies `httpOnly`. El middleware/Server
Components la leen en servidor; el cliente nunca ve la `service-role key`. El
usuario es redirigido a `/access-denied` cuando su rol o módulo no le permite la
ruta.

---

## 7. Datos (Supabase)

### 7.1 Esquemas

| Esquema | Contenido | Expuesto |
| --- | --- | --- |
| `public` | 31 tablas de dominio y RPC que consume la API | Sí, con privilegios revocados a `anon`/`authenticated` |
| `private` | Funciones auxiliares (autorización, validación, triggers, ranking) | No |
| `auth` | Usuarios de Supabase Auth | Gestionado por Supabase |
| `storage` | Objetos de los buckets privados | Solo por URL firmada |
| `extensions` | `vector` (pgvector) | No |

Datos verificados tras la migración al proyecto del cliente (informe del
11/12/2026): 31 tablas, 89 funciones en `public` + 53 en `private`, 73 llaves
foráneas, 35 disparadores activos, RLS activo en las 31 tablas.

### 7.2 Modelo de dominio (visión funcional)

| Conjunto | Tablas representativas | Uso |
| --- | --- | --- |
| Catálogo documental | `normative_documents`, `document_versions`, fragmentos vectoriales | normas oficiales, versiones y troceado indexado |
| Módulos y ámbitos | tablas de módulos, permisos y asignación por usuario | alcance de cada docente/administrador |
| Conversación | conversaciones y mensajes | historial y contexto del chat |
| Aprendizaje | memoria FAQ y candidatos | respuestas gobernadas por casos revisados |
| Operación | casos de consulta y adjuntos | curaduría humana de preguntas sin respuesta |

Los nombres concretos y el detalle de columnas viven en `supabase/migrations/`;
ante cualquier duda, manda la migración.

### 7.3 Reglas de datos

1. Toda migración nueva se acompaña de su suite pgTAP en
   `supabase/tests/database/` y pasa por CI antes del merge.
2. Toda escritura de datos en producción exige confirmar el proyecto destino y
   leer el esquema antes de escribir.
3. No se borra ni se recrea el proyecto para "limpiar": se pierden Auth y Storage.
4. Los buckets son privados; las políticas de `storage.objects` son
   `RESTRICTIVE FOR ALL` (cuatro, definidas en las migraciones
   `20260809194717` y `20260905100000`). Cualquier restauración debe comprobar
   que esas cuatro políticas existen y son idénticas.
5. La dimensión vectorial es fija: 1536.

### 7.4 Migraciones y pruebas de base

- 86 migraciones en `supabase/migrations/`, desde `2026-08` hasta
  `20261122000000_current_user_access_context.sql`.
- 39 suites pgTAP en `supabase/tests/database/`.
- CI ejecuta `supabase start`, `supabase db reset` y `supabase test db`.

---

## 8. Motor RAG

### 8.1 Ingesta documental

```
Administrador sube PDF/DOCX/DOC/XLSX
        │
        ▼
API guarda el original en Storage (bucket normative-documents, privado)
        │
        ▼
Trabajo de ingesta (worker embebido en la API, con lease de 300 s)
  1. Extracción de texto
     · PDF: pdf-parse; si hay sidecar MinerU, Markdown enriquecido
     · Escaneados sin capa de texto: OCR con tesseract.js (spa)
     · DOCX: mammoth · DOC: word-extractor · XLSX: exceljs
  2. Normalización y troceado en fragmentos
  3. Contextualización y reintento si aplica
  4. Embeddings (1536 dimensiones) vía gateway de IA
  5. Escritura de fragmentos vectoriales y estado de ingesta
        │
        ▼
Estado por versión (ingestion_status): pendiente → procesando → indexed | error
```

Notas operativas:

- El worker corre **dentro del proceso de la API** (no hay proceso aparte
  posible en el plan gratuito de Render). `RAG_INGESTION_WORKER_ENABLED` debe
  estar activo en producción; el valor por defecto del código es `false`.
- `scripts/reindex-rag-documents.mjs` (`npm run rag:reindex`) reprocesa el corpus.
- `scripts/mineru-sidecar.mjs` (`npm run rag:mineru`) levanta MinerU en local
  como herramienta de preprocesamiento; no es parte del runtime.

### 8.2 Consulta

```
Docente pregunta en el chat
        │
        ▼
POST /chat/stream  (SSE con eventos progresivos)
        │
        ▼
Clasificación: conversación social  ·  consulta normativa
        │
   (consulta normativa)
        ▼
Recuperación: fragmentos elegibles del módulo del usuario, solo de versiones
aprobadas, vigentes, activas y con fragmentos indexados
   · umbral de similitud 0.5 · 5 fragmentos
        │
        ├─ sin evidencia suficiente ──► abstención (no inventa)
        │
        ▼
Generación con citas: documento, versión, página/sección
   · modelo principal RAG_ANSWER_MODEL · respaldo RAG_ANSWER_FALLBACK_MODEL
   · límites propios de reintentos y timeout para no bloquear al usuario
        │
        ▼
Persistencia de conversación y mensaje
   · si queda sin respuesta o con evidencia insuficiente → caso de consulta
        │
        ▼
Interfaz muestra fuentes descargables y opción de retroalimentación
```

Fallos del proveedor de IA: si el gateway no está disponible o no hay saldo, el
stream emite el evento de error `CHAT_AI_UNAVAILABLE` y la interfaz muestra el
aviso de límite de uso de IA sin ofrecer reintento inmediato.

### 8.3 Aprendizaje (memoria FAQ)

`apps/api/src/learning` permite que respuestas ya revisadas por administración
gobiernen respuestas futuras (memoria FAQ). Si se activa, requiere
`FAQ_MEMORY_FINGERPRINT_SECRET` (≥ 32 caracteres) y `js-tiktoken` para contar
tokens.

---

## 9. Autenticación, autorización y roles

| Rol | Alcance |
| --- | --- |
| Docente / usuario | Chat, historial, perfil y guía |
| Administrador delegado | Documentos y usuarios de su ámbito |
| Administrador | Catálogo, módulos, operaciones y usuarios |
| Superadministrador | Todo, incluida configuración sensible |
| Auditor | Lectura de casos y evidencias |

Los permisos se resuelven **por módulo** (`module-permissions`) y **por ámbito**
(`administration`), no solo por rol global. La función SQL
`current_user_access_context` centraliza el contexto de acceso del usuario.

---

## 10. Salud y observabilidad

| Endpoint | Uso | Respuesta esperada |
| --- | --- | --- |
| `GET /health` | Liveness y chequeo de despliegue de Render | `200 {"service":"avend-asesor-api","status":"ok"}` |
| `GET /health/ready` | Disponibilidad de dependencias (base de datos + proveedor de IA) | `200` o `503` |

- `.github/workflows/keep-api-warm.yml` hace una petición periódica cada ~5 min
  para mitigar el arranque en frío del plan gratuito de Render (duerme tras
  ~15 min).
- No hay monitoreo externo configurado como servicio (ver riesgos).

---

## 11. Riesgos arquitectónicos conocidos

| Riesgo | Causa | Mitigación actual |
| --- | --- | --- |
| Chat sin respuestas | Proveedor de IA sin saldo o con tope agotado | Aviso `CHAT_AI_UNAVAILABLE`; recargar saldo y elevar el tope de la clave |
| Despliegue en verde con asistente caído | `/health` no comprueba dependencias (decisión deliberada, ADR-0040) | Monitorear `/health/ready` por separado |
| Arranque lento | Plan gratuito de Render | Workflow de calentamiento; plan pago |
| Límite de payload | Vercel Hobby ≈ 4,5 MB | Subida directa de archivos grandes al API |
| Límites de Supabase Free | 500 MB de base, 1 GB de Storage, pausa tras ~1 semana sin actividad | Vigilancia manual; plan pago |
| Sin backups automáticos | Supabase Free no incluye respaldo | Script de respaldo manual (ver 04) |
| Acoplamiento a Supabase | Auth, Storage, RLS y vectores integrados | Documentado para una eventual migración |
| Límite de uso de IA visible en producción | Cuota/saldo del proveedor | Acción del Product Owner |

---

## 12. Documentos fuente (para trazabilidad)

- `package.json`, `apps/api/package.json`, `apps/web/package.json`, `package-lock.json`
- `apps/api/src/config/ai-gateway.ts`, `environment.validation.ts`
- `apps/api/src/**/*.controller.ts`, `apps/web/src/app/**`
- `supabase/migrations/`, `supabase/config.toml`
- `docs/info/01_ESTADO_ACTUAL_Y_STACK.md` (30/11/2026)
- `docs/info/03_INFRAESTRUCTURA_VERCEL_RENDER_SUPABASE.md` (30/11/2026)
- `docs/sistema/01_VISION_Y_ARQUITECTURA.md`, `02_DATOS_API_SEGURIDAD_Y_OPERACION.md`
- `docs/transferencia/INFORME_MIGRACION_2026-12-11.md`, `CIERRE_PARCIAL_20261215.md`

Si este documento y el código no coinciden, **manda el código**; corregir esta
guía es parte del mismo cambio.
