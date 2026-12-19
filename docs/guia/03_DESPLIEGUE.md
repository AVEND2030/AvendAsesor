# 03 · Despliegue

> Estado documentado: `main@bd32af2` · 19 de diciembre de 2026
> Producción = cuentas del cliente. Origen = cuentas anteriores del equipo.
> Verificar siempre en qué cuenta se está operando antes de tocar nada.

---

## 1. Panorama

| Capa | Proveedor | Producción (cliente) | Origen (equipo) |
| --- | --- | --- | --- |
| Web Next.js | Vercel (región `pdx1`) | `https://avend-asesor.vercel.app` | `https://avend-asesor-web.vercel.app` |
| API NestJS | Render (Oregón, plan Free) | `https://avend-asesor-api-bjge.onrender.com` | `https://avend-asesor-api.onrender.com` |
| Datos, Auth, Storage | Supabase | `qwdjcuhbfbrpyqsglyrv` (`sa-east-1`, PostgreSQL 17.12) | `blxrdotroysitfyehmqw` (`us-west-2`, PostgreSQL 17.6) |
| CI/CD | GitHub Actions | repositorio `AVEND2030/AvendAsesor` | mismo repositorio |
| IA | OpenRouter | cuenta del cliente | cuenta del equipo |

El 19/12/2026 las cuatro URLs responden `200`, incluidas las de origen. Hay que
decidir si los despliegues de origen se desmantelan o se conservan: mientras
existan, duplican superficie y pueden confundir a quien herede el sistema.

---

## 2. Orden de un despliegue

Un cambio que afecta a varias capas se publica en este orden:

1. **Supabase** (migraciones y configuración de Auth/Storage).
2. **API** (Render) con las variables nuevas ya cargadas.
3. **Web** (Vercel) con las variables nuevas ya cargadas.

Motivo: el código nuevo de la API y de la web puede depender de objetos de base
de datos o de variables; al revés deja una ventana con la app pidiendo algo que
todavía no existe.

Antes de fusionar a `main`, el PR debe tener los dos checks en verde:
`validate` y `pgTAP`.

---

## 3. Supabase (base de datos, Auth y Storage)

### 3.1 Migraciones

- Las 86 migraciones viven en `supabase/migrations/` y son la fuente de verdad
  del esquema.
- El esquema de producción debe coincidir con las migraciones fusionadas en
  `main`. Un PR que toque `supabase/migrations/` exige aplicar la migración en
  producción después del merge.
- **Sin migración nunca se edita el esquema a mano** salvo restauración
  autorizada (ver [04](04_RESPALDO_Y_RECUPERACION.md)).
- Antes de escribir datos o aplicar SQL en producción: confirmar el proyecto
  destino (`qwdjcuhbfbrpyqsglyrv`) y leer el esquema. Un script dirigido al
  proyecto equivocado es un incidente.
- No ejecutar migraciones históricas completas para "reparar" algo: se arregla la
  aplicación de las políticas/objetos concretos, dentro de una transacción y con
  precondiciones, como se hizo el 15/12/2026 con las cuatro políticas
  `RESTRICTIVE FOR ALL` de `storage.objects`.

### 3.2 Configuración de Auth

| Ajuste | Valor esperado |
| --- | --- |
| Site URL | URL pública de producción (`https://avend-asesor.vercel.app`) |
| Redirect URLs | `https://avend-asesor.vercel.app/**` y las rutas de callback usadas |
| Registro por correo | Habilitado |
| Confirmación de correo | Habilitada |
| SMTP personalizado | **Pendiente**: según el cierre parcial del 15/12/2026 estaba desactivado; falta proveedor, remitente y probar entrega |

No se escribe ningún valor de clave aquí. Los secretos de Auth viven en el panel.

### 3.3 Storage

Dos buckets privados:

- `normative-documents` — PDFs y documentos aprobados con sus versiones.
- `consultation-case-attachments` — adjuntos de casos de consulta.

Las políticas de `storage.objects` son **cuatro reglas `RESTRICTIVE FOR ALL`**,
definidas en las migraciones `20260809194717` y `20260905100000`. Si tras una
restauración el bucket aparece sin políticas, hay que volver a crearlas con esa
definición exacta y verificar nombre, roles, comando, carácter restrictivo y
`USING`/`WITH CHECK`.

---

## 4. API en Render

### 4.1 Qué debe tener el servicio

| Propiedad | Valor |
| --- | --- |
| Repositorio | `AVEND2030/AvendAsesor` |
| Rama | `main` |
| Región | Oregón |
| Plan | Free |
| `autoDeploy` | Activado desde `main` |
| `healthCheckPath` | **`/health`** (nunca `/health/ready`) |
| Build | `npm ci` y `npm run build --workspace=api` (definido en el panel; confirmar en el servicio vigente) |
| Start | `npm run start:prod --workspace=api` → `node dist/main` (confirmar en el panel) |
| Variables | Las de `apps/api/.env.example` cargadas en el panel |

### 4.2 Variables obligatorias en el panel

```text
NODE_ENV=production
PORT=<puerto que asigne Render>
WEB_ORIGIN=https://avend-asesor.vercel.app
SUPABASE_URL=https://<ref>.supabase.co
SUPABASE_SERVICE_ROLE_KEY=<secreto del proyecto de producción>
```

Operativas (misma lista que en instalación):

```text
OPENROUTER_API_KEY=<clave>
AI_GATEWAY_BASE_URL=https://openrouter.ai/api/v1
RAG_EMBEDDING_MODEL=...
RAG_ANSWER_MODEL=...
RAG_ANSWER_FALLBACK_MODEL=...
RAG_ADVISORY_MODEL=...
RAG_ADVISORY_FALLBACK_MODEL=...
RAG_SUMMARY_MODEL=...
RAG_INGESTION_WORKER_ENABLED=true
FAQ_MEMORY_FINGERPRINT_SECRET=<si aplica>
```

> Al transferir el sistema de cuenta, los **modelos efectivos** deben copiarse
> tal cual están en el servicio de origen: los valores por defecto del código
> (`text-embedding-3-small`, `gpt-4o-mini`) no son necesariamente los de
> producción, y cambiar el modelo de embeddings invalida los vectores.

### 4.3 Límites del plan gratuito y mitigaciones

| Límite | Efecto | Mitigación |
| --- | --- | --- |
| Suspensión tras ~15 min sin tráfico | Primer request en frío (decenas de segundos) | `.github/workflows/keep-api-warm.yml` cada ~5 min |
| 512 MB de RAM | Riesgo de OOM con ingesta simultánea | Ingesta de a una tanda; plan pago |
| 5 GB de tráfico al mes | Al superarlo se factura a $0.15/GB o se limita | Vigilar el panel |
| 500 minutos de build | Puede agotarse con muchos merges | Reutilizar caché de npm |
| 5 builds retenidos | Rollback limitado a los últimos despliegues | No borrar despliegues buenos |
| Disco efímero | Nada persistente | Todo estado va en Supabase |

### 4.4 Diagnóstico de la API

```bash
curl -i https://avend-asesor-api-bjge.onrender.com/health
curl -i https://avend-asesor-api-bjge.onrender.com/health/ready
```

- `/health` responde 200 aunque el proveedor de IA no tenga saldo.
- `/health/ready` responde 503 si falla la base o el proveedor de IA.
- Los logs de Render se consultan desde el panel; la API de logs usa `resource`
  (no `resourceId`).

---

## 5. Web en Vercel

### 5.1 Qué debe tener el proyecto

| Propiedad | Valor |
| --- | --- |
| Repositorio | `AVEND2030/AvendAsesor` |
| Root directory | `apps/web` |
| Framework | Next.js (autodetectado) |
| Rama de producción | `main` |
| Región | `pdx1` (`apps/web/vercel.json`) |
| Dominio | `https://avend-asesor.vercel.app` (dominio propio pendiente) |

### 5.2 Variables en el panel

```text
NEXT_PUBLIC_SUPABASE_URL=https://<ref>.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=<clave publicable del proyecto de producción>
ADMIN_API_URL=https://avend-asesor-api-bjge.onrender.com
APP_URL=https://avend-asesor.vercel.app
```

Reglas:

1. Solo las dos `NEXT_PUBLIC_*` son públicas.
2. La `service-role key` **jamás** se configura en Vercel.
3. `ADMIN_API_URL` y `APP_URL` se validan en servidor; HTTPS obligatorio.
4. Un cambio de dominio exige actualizar a la vez Vercel, Supabase Auth (site
   URL + redirect URLs), `WEB_ORIGIN` en Render, `APP_URL` en Vercel y
   `ADMIN_API_URL` si la API cambia de dirección.

### 5.3 Límites de Vercel Hobby relevantes

| Límite | Consecuencia en AVEND |
| --- | --- |
| Cuerpo de petición ≈ 4,5 MB | Los PDFs grandes viajan directo del navegador al API |
| 100 GB de transferencia al mes | Vigilar descargas de documentos |
| 1 M de peticiones CDN y 1 M de invocaciones al mes | No es el cuello hoy |
| Funciones efímeras (sin procesos persistentes) | El worker de ingesta no puede vivir en Vercel |
| Hobby no está pensado para uso comercial | Si el producto se comercializa, requiere Pro |

---

## 6. CI/CD en GitHub Actions

### 6.1 `ci.yml`

Disparadores: `pull_request` y `push` a `main`. Permiso del token: `contents: read`.
Concurrencia por workflow y ref con `cancel-in-progress: true`.

| Job | Pasos | Qué protege |
| --- | --- | --- |
| `validate` | checkout · setup-node con `.nvmrc` · `npm ci` · `lint` · `typecheck` · `test:coverage` · `test:e2e` · `build` · `verify:build-artifacts` | Código y artefactos |
| `pgTAP` | checkout · setup-node · `supabase/setup-cli@v3` versión `2.109.0` · `supabase start` · `supabase db reset` · `supabase test db` | Esquema, funciones y RLS |

Requisito operativo: la rama `main` debe exigir ambos checks antes de fusionar.

### 6.2 `keep-api-warm.yml`

Petición periódica cada ~5 minutos para mitigar el arranque en frío de Render
Free. No sustituye un plan pago ni un monitor externo.

### 6.3 Flujo de un cambio

```
rama → commit → push → PR → CI (validate + pgTAP) → revisión cruzada → merge a main
                                                                         │
                                      Supabase (migración) → Render (autoDeploy) → Vercel
                                                                         │
                                                         verificación en producción
```

---

## 7. Verificación post-despliegue

Obligatoria antes de declarar un cambio como terminado:

1. `GET https://avend-asesor-api-bjge.onrender.com/health` → `200` y
   `{"service":"avend-asesor-api","status":"ok"}`.
2. `GET .../health/ready` → `200` (si devuelve 503, revisar base y proveedor de
   IA antes de culpar al despliegue).
3. Web: `https://avend-asesor.vercel.app` carga y permite iniciar sesión.
4. Sesión de administración: el panel y la biblioteca cargan.
5. Sesión de docente: el chat responde con citas o, si no hay cuota de IA,
   muestra el aviso de límite de uso sin romper la página.
6. Descarga de un documento (DOCX/PDF) desde el panel y desde una cita.
7. Si el cambio tocó Auth: probar registro/confirmación o recuperación con un
   correo real de prueba.

**Regla de credenciales:** la validación usa una sesión real con la cuenta de
prueba que provee el Product Owner. Las credenciales no se escriben en archivos,
Git, memoria ni informes; el token de acceso es de vida corta, se guarda solo en
la variable de entorno del proceso y se elimina al terminar.

---

## 8. Rollback

| Capa | Cómo se revierte | Advertencia |
| --- | --- | --- |
| Vercel | "Instant Rollback" al despliegue anterior | Las variables de entorno no vuelven solas |
| Render | Rollback al despliegue anterior desde el panel (últimos 5 builds en Hobby) | Un build nuevo puede fallar si el arranque valida variables |
| GitHub | Revertir el merge en `main` con un nuevo PR | Dispara un nuevo despliegue |
| Supabase | No hay rollback de migración | Restaurar desde respaldo; por eso se respalda antes |

Para cambios de base de datos, el rollback real se prepara **antes**: respaldo
verificado y, si aplica, script de reversión probado en local.

---

## 9. Cambio de dominio o de cuentas

Checklist para mover el sistema a otro dominio o cuenta:

1. Crear los proyectos nuevos y cargar todas las variables.
2. Copiar el esquema con migraciones y verificar datos (conteos y comprobaciones).
3. Recrear buckets, políticas de Storage y redirect URLs de Auth.
4. Desplegar API y verificar `/health` y `/health/ready`.
5. Desplegar web apuntando a la nueva API y nuevo Supabase.
6. Probar sesión de administración, sesión docente, chat con citas y descargas.
7. Solo entonces retirar los proyectos anteriores.
8. Registrar el cambio en la documentación y en el inventario de costos.

Guía de traspaso histórica con el detalle de lo hecho en diciembre de 2026:
`docs/transferencia/GUIA_TRANSFERENCIA_AVEND_ASESOR.md` y
`docs/entrega/TRASPASO_AL_CLIENTE.md`.

---

## 10. Pendientes operativos conocidos (a la fecha de corte)

| Pendiente | Impacto | Responsable |
| --- | --- | --- |
| SMTP propio desactivado | Correos de confirmación y recuperación salen por el remitente por defecto de Supabase | Cliente + soporte técnico |
| Validación con sesión de rol docente | No se acreditó sesión docente tras la migración | Equipo técnico |
| Chat con citas en producción | Muestra aviso de límite de uso de IA | Product Owner (cuota/proveedor) |
| Despliegues de origen todavía activos | Superficie duplicada y confusión | Product Owner decide desmantelar |
| Sin monitoreo externo de `/health/ready` | Caídas detectadas por el usuario | Equipo técnico |
| Sin backups automáticos | Solo respaldo manual con script | Ver [04](04_RESPALDO_Y_RECUPERACION.md) |
