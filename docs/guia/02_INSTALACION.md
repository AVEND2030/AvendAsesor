# 02 · Instalación y entorno local

> Estado documentado: `main@bd32af2` · 19 de diciembre de 2026
> Objetivo: tener el sistema completo corriendo en una máquina de desarrollo, con
> base de datos local propia y sin tocar producción.

---

## 1. Requisitos previos

| Herramienta | Versión | Para qué |
| --- | --- | --- |
| Node.js | `24.22.2` (rango `>=24.22.2 <25`, `.nvmrc`) | monorepo y build |
| npm | `11.16.0` o superior (`<12`) | workspaces |
| Git | reciente | control de versiones |
| Docker | Docker Desktop encendido | motor del Supabase local |
| Supabase CLI | `2.109.0` (la que fija el CI) | base de datos local y migraciones |

Opcional:

- `psql` 17 anterior, solo si se van a inspeccionar volcados fuera del contenedor.
- Una clave de OpenRouter para probar el chat real. Sin ella el proyecto arranca
  igual; las llamadas de IA fallarán hasta que se configure.

Verificar:

```bash
node -v        # v24.22.2
npm -v         # 11.16.x
supabase --version
docker info    # debe responder sin error
```

---

## 2. Clonar e instalar dependencias

```bash
git clone https://github.com/AVEND2030/AvendAsesor.git
cd AvendAsesor
npm ci
```

`npm ci` instala exactamente lo que fija `package-lock.json` (1.295 paquetes de
terceros) en los tres workspaces: `apps/web`, `apps/api` y `packages/shared`.

> No usar `npm install` para reproducir; puede mover versiones del lockfile.

---

## 3. Levantar Supabase local

El proyecto local está definido en `supabase/config.toml`. Usa **puertos
personalizados** para no chocar con otras instalaciones:

| Servicio | Puerto |
| --- | --- |
| API (PostgREST/Auth/Storage) | `55321` |
| Base de datos PostgreSQL | `55322` |
| Studio | `55323` |
| SMTP de pruebas (Inbucket) | `55324` |
| Analytics | `55327` |
| Pooler | `55329` |

```bash
supabase start          # arranca los contenedores
supabase db reset       # aplica las 86 migraciones sobre base limpia
supabase status -o env  # imprime URL, anon key y service_role local
```

`supabase status -o env` devuelve los valores locales que se copian a los `.env`
solo para desarrollo. **Nunca** deben llevarse a producción: el script de
respaldo aborta si detecta mezcla de orígenes.

Notas:

- No hay `supabase/seed.sql`. Los datos de demostración se crean con
  `npm run demo:seed` (ver sección 6).
- `supabase db reset` borra y vuelve a crear la base local; es seguro en local y
  está prohibido en producción.
- El Auth local tiene `site_url = http://localhost:3000` y tres URLs de
  redirección de callback para `/auth/confirmed`, `/auth/update-password` y
  `/profile`.

---

## 4. Variables de entorno

Cada app tiene su propio archivo de ejemplo. Los archivos reales están ignorados
por Git (`.env*` ignorado salvo `.env.example`).

| Archivo | App | Copiar desde |
| --- | --- | --- |
| `apps/api/.env` | API NestJS | `apps/api/.env.example` |
| `apps/web/.env.local` | Web Next.js | `apps/web/.env.example` |

Reglas:

1. **La API usa `.env`, no `.env.local`** (ConfigModule carga `.env`).
2. Los opcionales se **descomentan solo al asignar valor**. Un opcional
   descomentado y vacío rompe el arranque porque Zod lo rechaza.
3. La `service-role key` solo existe en `apps/api/.env`. Nunca en web ni con
   prefijo `NEXT_PUBLIC_`.

### 4.1 API — `apps/api/.env`

Obligatorias:

```dotenv
NODE_ENV=development
PORT=3001
WEB_ORIGIN=http://localhost:3000
SUPABASE_URL=http://127.0.0.1:55321
SUPABASE_SERVICE_ROLE_KEY=<service_role del Supabase local>
```

Gateway de IA (opcional; si existen ambas claves, OpenRouter prevalece):

```dotenv
# OPENROUTER_API_KEY=<clave>
# OPENAI_API_KEY=<clave>
# AI_GATEWAY_BASE_URL=https://openrouter.ai/api/v1
```

Modelos (opcional; por defecto en código `text-embedding-3-small` y `gpt-4o-mini`):

```dotenv
# RAG_EMBEDDING_MODEL=
# RAG_ANSWER_MODEL=
# RAG_ANSWER_FALLBACK_MODEL=
# RAG_ADVISORY_MODEL=
# RAG_ADVISORY_FALLBACK_MODEL=
# RAG_SUMMARY_MODEL=
```

Ingesta y chat (opcional; valores por defecto entre paréntesis):

```dotenv
# RAG_INGESTION_WORKER_ENABLED=false
# RAG_INGESTION_LEASE_SECONDS=300
# RAG_MATCH_THRESHOLD=0.5
# RAG_MATCH_COUNT=5
# RAG_CONTEXTUAL_RETRY_ENABLED=true
# RAG_MINERU_SIDECAR_ENABLED=true
# CHAT_HISTORY_LIMIT=20
# FAQ_MEMORY_FINGERPRINT_SECRET=<mínimo 32 caracteres, si se usa memoria FAQ>
```

> Para que la ingesta de documentos funcione en local hay que activar
> `RAG_INGESTION_WORKER_ENABLED=true` y configurar una clave de IA: sin
> embeddings no se indexa nada.

### 4.2 Web — `apps/web/.env.local`

```dotenv
NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:55321
NEXT_PUBLIC_SUPABASE_ANON_KEY=<anon key del Supabase local>
ADMIN_API_URL=http://localhost:3001
APP_URL=http://localhost:3000
```

- Las dos `NEXT_PUBLIC_*` son las únicas variables que ve el navegador.
- `ADMIN_API_URL` y `APP_URL` se usan en servidor (BFF). En producción ambas
  deben ser HTTPS y `APP_URL` debe figurar en las redirect URLs de Supabase Auth.
- El navegador no llama al API administrativo para operaciones normales; el BFF
  hace de intermediario con el token de sesión.

---

## 5. Arrancar en desarrollo

En dos terminales, desde la raíz:

```bash
npm run dev:api    # NestJS en http://localhost:3001
npm run dev:web    # Next.js en http://localhost:3000
```

Comprobaciones rápidas:

```bash
curl http://localhost:3001/health
# {"service":"avend-asesor-api","status":"ok"}
```

- `GET /health/ready` devuelve `503` si la base o el proveedor de IA no están
  disponibles; es esperado al principio si no hay clave de IA.
- La web queda en `http://localhost:3000`.

---

## 6. Datos de demostración

| Comando | Qué hace | Ámbito |
| --- | --- | --- |
| `npm run demo:seed` | Siembra datos demo | Local / desarrollo |
| `npm run demo:verify` | Verifica los datos demo | Local / desarrollo |
| `npm run demo:backup:production` | Respalda datos demo de producción antes de tocarlos | Producción — requiere autorización |
| `npm run demo:seed:production` | Siembra datos demo en producción | Producción — requiere autorización |
| `npm run demo:verify:production` | Verifica datos demo en producción | Producción |

Los tres últimos apuntan a producción: **no ejecutarlos sin autorización
explícita del Product Owner.** Un seed mal dirigido ensucia datos reales.

---

## 7. Pruebas y verificación

Todos los comandos se ejecutan desde la raíz.

| Comando | Qué valida |
| --- | --- |
| `npm run lint` | ESLint en web y api |
| `npm run typecheck` | TypeScript (web incluye `next typegen`) |
| `npm run test` | Pruebas unitarias de ambos workspaces |
| `npm run test:coverage` | Cobertura (Vitest y Jest) |
| `npm run test:e2e` | Pruebas end-to-end del API (Supertest) |
| `npm run verify:build-artifacts` | Verifica artefactos de build de la web (trazabilidad de orientación) |
| `npm run build` | Build de producción de ambos workspaces |
| `supabase test db` | Suites pgTAP contra la base local |
| `npm run backup:supabase:selftest` | Autotest del script de respaldo |

Pruebas de base de datos, paso a paso:

```bash
supabase start
supabase db reset
supabase test db      # ejecuta las 39 suites pgTAP
```

Pruebas de aceptación específicas del API (requieren entorno configurado):

```bash
npm run acceptance:hito3 --workspace=api
npm run acceptance:auxiliares --workspace=api
npm run acceptance:chat-general --workspace=api
npm run acceptance:ley --workspace=api
```

El CI (`.github/workflows/ci.yml`) ejecuta exactamente `lint`, `typecheck`,
`test:coverage`, `test:e2e`, `build`, `verify:build-artifacts` y, en un job
separado, `supabase start` + `db reset` + `test db`. Si algo no pasa en local,
tampoco pasará en el PR.

---

## 8. Scripts disponibles

| Script raíz | Para qué |
| --- | --- |
| `dev:api`, `dev:web` | desarrollo en watch |
| `build`, `lint`, `lint:fix`, `typecheck`, `test`, `test:coverage`, `test:e2e` | calidad |
| `demo:seed`, `demo:verify` | datos de demostración locales |
| `backup:supabase` | respaldo de base y Storage (ver [04](04_RESPALDO_Y_RECUPERACION.md)) |
| `backup:supabase:selftest` | comprueba que el script detecta un respaldo roto |
| `rag:reindex` | reprocesa embeddings del corpus |
| `rag:mineru` | levanta el sidecar MinerU en local |

Utilidades del API (`npm run <script> --workspace=api`): `acceptance:hito3`,
`acceptance:auxiliares`, `acceptance:chat-general`, `acceptance:ley`.
En la web: `verify:build-artifacts`.

---

## 9. Problemas frecuentes

| Síntoma | Causa probable | Solución |
| --- | --- | --- |
| La API no arranca y Zod señala una variable | Un opcional quedó descomentado sin valor | Volver a comentarlo |
| `WEB_ORIGIN must use HTTPS` | `NODE_ENV=production` con origen `http://` | Usar HTTPS en producción; `development` en local |
| CORS bloquea al navegador | `WEB_ORIGIN` no coincide exactamente con la URL de la web (barra final, puerto, esquema) | Igualar ambos valores |
| `supabase start` falla por puerto ocupado | Otro stack Supabase o contenedor en 553xx | Detener el otro stack o revisar `config.toml` |
| El registro no redirige tras confirmar correo | URL de callback no permitida en Auth | Añadir la redirect exacta en `config.toml` (local) o en el panel (producción) |
| El chat devuelve error de IA en local | Falta `OPENROUTER_API_KEY` o saldo | Configurar la clave; probar `/health/ready` |
| Documentos quedan en "pendiente" | Worker de ingesta apagado | `RAG_INGESTION_WORKER_ENABLED=true` y clave de IA |
| Los PDFs grandes fallan desde la web | Límite de payload de Vercel (solo en despliegue) | En local no aplica; en producción la web usa subida directa al API |
| Script de respaldo rechaza el proyecto | Enlace de Supabase apuntando a otro proyecto | Revisar el enlace; ver brecha en [04](04_RESPALDO_Y_RECUPERACION.md) |

---

## 10. Higiene antes de abrir un PR

- `git status` limpio de archivos innecesarios; los `.env*` nunca aparecen.
- No commitear `docs/` de trabajo ni estado interno de herramientas de IA.
- Ejecutar localmente lo mismo que corre el CI.
- Si se añade una migración, incluir su suite pgTAP.
