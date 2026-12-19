# 04 · Respaldo y recuperación

> Estado documentado: `main@bd32af2` · 19 de diciembre de 2026
> Herramienta: `scripts/backup-supabase.mjs`
> Referencia detallada previa: `docs/operacion/GUIA_RESPALDO_RESTAURACION_20261202.md`

---

## 1. Por qué existe este procedimiento

El plan **Free de Supabase no incluye respaldos restaurables ni recuperación a
un punto en el tiempo (PITR)**. Un borrado accidental, una migración mal aplicada
o un error de datos en producción se perderían sin vuelta atrás.

Por eso el repositorio trae un script que:

1. Produce una carpeta fechada con **esquema, datos, roles y objetos de Storage**.
2. **Verifica** lo que produjo (tamaños, `sha256`, anclajes del volcado).
3. Permite una **restauración de prueba** en una base desechable que compara fila
   por fila: el respaldo no se supone, se demuestra.
4. Tiene autotest (`--self-test`) con sabotajes deliberados para comprobar que
   detecta un respaldo roto.

Es una **foto del momento** en que se ejecuta. No sustituye al plan pago: si se
necesita PITR, es un add-on de Supabase ($100/mes por 7 días de retención según
la página pública el 19/12/2026).

---

## 2. Qué incluye y qué no

| Se respalda | Archivo | Cómo se comprueba |
| --- | --- | --- |
| Esquema completo: tablas, funciones, políticas RLS, extensiones | `schema.sql.gz` | Contiene `vector`, RLS y al menos tantas tablas como la base |
| Datos de todos los esquemas (`public`, `auth`, `storage`, …) | `data.sql.gz` | Incluye `auth.users`, desactiva triggers, cada tabla del esquema tiene su bloque `COPY` y ninguno queda sin cerrar |
| Roles y sus límites | `roles.sql.gz` | Ajusta `anon` |
| Objetos de Storage de `normative-documents` y `consultation-case-attachments` | `storage/<bucket>/...` | `sha256` y tamaño **por objeto**, recomprobados en `--verify` |
| Manifiesto con tamaños, `sha256` y origen de los conteos | `MANIFIESTO.json` | `--verify` |
| Veredicto legible | `VERIFICACION.txt` | Lectura humana |

**No se respalda:** configuración del proyecto (Auth, proveedores, dominios),
variables de entorno, extensiones instaladas fuera de `schema.sql` y nada que
esté fuera de la base. Si no hay `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY`,
Storage se registra como «omitido» y el script termina con código 1.

**Límites conocidos:**

- Con `--linked` no hay cadena de conexión, así que los conteos del manifiesto se
  derivan del propio volcado: demuestra que **se restaura**, no que coincide con
  la base en ese instante. Para contrastar contra la base viva, usar `--db-url` o
  `BACKUP_DB_URL` con `--confirm-production-backup`.
- `--db-url` expone la cadena en la lista de procesos; para evitarlo, definir
  `BACKUP_DB_URL` en el entorno del proceso y omitir el argumento.
- La copia de Storage incluye objetos, no políticas ni configuración de buckets:
  eso viaja en `schema.sql`.

---

## 3. La herramienta

Archivo: `scripts/backup-supabase.mjs` (Node ≥ 24, Docker en marcha porque se usa
la imagen de Postgres para contar filas, CLI de Supabase instalado).

| Modo | Para qué |
| --- | --- |
| `node scripts/backup-supabase.mjs --db-url <cadena> --label local` | Respaldo directo contra una cadena |
| `BACKUP_DB_URL=<cadena> node scripts/backup-supabase.mjs --confirm-production-backup` | Igual, sin exponer la cadena en argumentos |
| `node scripts/backup-supabase.mjs --linked --confirm-production-backup` | Respaldo del proyecto enlazado con el CLI |
| `node scripts/backup-supabase.mjs --verify <carpeta>` | Verificación independiente |
| `node scripts/backup-supabase.mjs --restore-check <carpeta> --container <nombre> --confirm-restore-check` | Restauración de prueba y contraste fila por fila |
| `node scripts/backup-supabase.mjs --self-test` | 13 casos: uno sano y 12 sabotajes |

Garantías del script:

- **Nunca escribe en el origen**: solo `pg_dump` y `select count(*)`.
- **Nunca** crea copia de producción sin `--confirm-production-backup`.
- La salida va fuera del repositorio por defecto
  (`C:\Users\<usuario>\AvendAsesor-backups`).
- Escribe en una carpeta `….partial` y renombra solo al terminar: un fallo a mitad
  no deja algo con apariencia de respaldo bueno.
- **Nunca imprime** usuario, contraseña ni clave; solo host, puerto y nombre de
  la base.
- Usa credenciales de Storage del **mismo** proyecto que la base; si no coinciden
  (o apuntan al Supabase local) aborta en lugar de mezclar orígenes. `--no-storage`
  omite Storage a propósito.

---

## 4. ⚠️ Brecha vigente: el script apunta al proyecto de origen

Estado comprobado el 19/12/2026:

| Elemento | Valor actual | Valor esperado (producción del cliente) |
| --- | --- | --- |
| Constante `PRODUCTION_PROJECT_REF` en `scripts/backup-supabase.mjs` | `blxrdotroysitfyehmqw` | `qwdjcuhbfbrpyqsglyrv` |
| Enlace local `supabase/.temp/project-ref` | `blxrdotroysitfyehmqw` | `qwdjcuhbfbrpyqsglyrv` |

Consecuencia: el modo `--linked` **se negará** a respaldar el proyecto productivo
actual (`El proyecto enlazado ... no es el productivo autorizado`).

Hasta que se corrija (cambio de código más `supabase link` al proyecto nuevo):

- Usar `--db-url` o `BACKUP_DB_URL` con la cadena del proyecto
  `qwdjcuhbfbrpyqsglyrv` y `--confirm-production-backup`.
- Cargar `SUPABASE_URL` y `SUPABASE_SERVICE_ROLE_KEY` del proyecto
  `qwdjcuhbfbrpyqsglyrv` **solo en la sesión** que ejecuta el respaldo.
- No interpretar un respaldo del proyecto de origen como respaldo de producción:
  son bases distintas.

Corregir la constante y el enlace es una tarea de mantenimiento pendiente; no un
cambio de datos.

---

## 5. Procedimiento: respaldar producción

```powershell
# 1. Confirmar el proyecto destino. Debe ser qwdjcuhbfbrpyqsglyrv.
Get-Content supabase\.temp\project-ref

# 2. Credenciales del proyecto de producción, SOLO en el proceso actual.
#    Panel de Supabase -> Project Settings -> API.
$env:SUPABASE_URL = "https://<ref-produccion>.supabase.co"
$env:SUPABASE_SERVICE_ROLE_KEY = "<service_role de produccion>"
$env:BACKUP_DB_URL = "postgresql://<usuario>:<clave>@<host-pooler>:5432/postgres"

# 3. Respaldo (preferir BACKUP_DB_URL para no exponer la cadena en argumentos)
node scripts/backup-supabase.mjs --confirm-production-backup `
  --out "D:\RespaldosAVEND"

# 4. Verificación independiente de lo generado
node scripts/backup-supabase.mjs --verify "D:\RespaldosAVEND\avend-backup-<fecha>-produccion"

# 5. Limpiar la sesión
Remove-Item Env:SUPABASE_URL, Env:SUPABASE_SERVICE_ROLE_KEY, Env:BACKUP_DB_URL
```

### Respaldo local (entorno de prueba)

```powershell
$map = @{}
foreach ($l in (cmd /c "supabase status -o env" 2>$null)) {
  if ($l -match '^([A-Z_]+)=(.+)$') { $map[$Matches[1]] = $Matches[2].Trim('"') }
}
$env:SUPABASE_URL = $map['API_URL']
$env:SUPABASE_SERVICE_ROLE_KEY = $map['SECRET_KEY']

node scripts/backup-supabase.mjs `
  --db-url postgresql://postgres:postgres@127.0.0.1:55322/postgres --label local
```

### Autotest

```powershell
node scripts/backup-supabase.mjs --self-test
```

Debe reportar los 13 casos con `"detectado": true`; si alguno falla, el script se
declara no confiable y devuelve código 1.

---

## 6. Procedimiento: restauración de prueba (obligatoria antes de confiar)

Se ejecuta contra una base desechable del **mismo** servidor local y la borra al
terminar. No toca producción.

```powershell
node scripts/backup-supabase.mjs --restore-check `
  "D:\RespaldosAVEND\avend-backup-<fecha>-produccion" `
  --container supabase_db_AvendAsesor --confirm-restore-check
```

Pasos que ejecuta:

1. Verifica el manifiesto (`sha256`, tamaños, descompresión, anclajes, Storage).
2. Exige que el contenedor use la imagen local de Supabase; en otra imagen se
   niega. Sin `--confirm-restore-check` tampoco arranca.
3. Crea la base `restore_check_<marca>`.
4. Crea el preludio que Supabase administra fuera de las migraciones: esquemas
   `extensions`, `auth`, `storage`, `vault`, `graphql`; roles `anon`,
   `authenticated`, `service_role`; funciones `auth.uid()`, `auth.role()`,
   `auth.jwt()`; tabla mínima `auth.users(id)` y publicación `supabase_realtime`.
5. Aplica `schema.sql` con `ON_ERROR_STOP=1`, sin tolerar errores.
6. Carga los bloques `COPY` de `public` y contrasta contra el manifiesto las filas
   por tabla, el número de funciones de `public` y el número de políticas RLS.
7. Borra la base desechable y los temporales, pase lo que pase.

Evidencia de la última ejecución registrada (02/12/2026, base local de 31 tablas):
`Restauración de prueba OK: 31 tablas, 89 funciones y 1 políticas contrastadas`.
Controles negativos probados: quitar una fila de `modules` y recalcular el
manifiesto falla con `modules: 14 filas restauradas de 15`; recortar `data.sql`
hace que `--verify` detecte un bloque `COPY` sin cerrar.

---

## 7. Procedimiento: restauración real (incidente)

> **No ejecutado nunca contra producción.** Requiere autorización explícita del
> Product Owner y una ventana sin uso. Es el procedimiento documentado, no una
> prueba realizada.

1. **Detener el uso:** avisar a los usuarios y, si aplica, poner el servicio en
   mantenimiento.
2. **Elegir el respaldo:** el más reciente que pase `--verify`.
3. **Crear el destino:** proyecto Supabase nuevo (recomendado) o vaciar el
   existente. Restaurar sobre el proyecto en uso solo con autorización explícita.
4. **Aplicar esquema y roles** con `psql` con `ON_ERROR_STOP=1`:

   ```powershell
   $env:PGPASSWORD = "<contraseña del proyecto destino>"
   psql "postgresql://postgres:<ref>:<clave>@<host>:5432/postgres" -v ON_ERROR_STOP=1 -f schema.sql
   psql "postgresql://postgres:<ref>:<clave>@<host>:5432/postgres" -v ON_ERROR_STOP=1 -f roles.sql
   ```

   En un proyecto Supabase real los esquemas `auth` y `storage` ya existen; el
   preludio mínimo solo hace falta en una base desnuda.
5. **Cargar datos:** `psql -f data.sql` con la base sin tráfico. Es el paso más
   lento.
6. **Restaurar Storage:** subir de nuevo los objetos de
   `storage/<bucket>/...` respetando la ruta relativa (el nombre del archivo es la
   ruta dentro del bucket).
7. **Comprobar:**
   - Repetir los conteos del manifiesto contra la base restaurada.
   - Verificar las **cuatro políticas `RESTRICTIVE FOR ALL` de `storage.objects`**
     (migraciones `20260809194717` y `20260905100000`): nombre, tabla, roles,
     comando, carácter restrictivo, `USING` y `WITH CHECK`. Fue el fallo real
     detectado tras la migración de diciembre de 2026.
   - Iniciar sesión con una cuenta conocida y abrir una conversación con fuentes.
   - Consultar y descargar un documento normativo.
   - Si aplica, verificar con `SET LOCAL ROLE` que `anon` y `authenticated` no ven
     objetos de los buckets privados.
8. **Registrar:** qué respaldo se usó, a qué hora, qué se perdió (ventana entre
   respaldo e incidente) y quién lo autorizó.

---

## 8. Dónde, cuánto y quién

| Decisión | Valor |
| --- | --- |
| Ubicación | Fuera del repositorio y, preferiblemente, en otra unidad física o medio externo |
| Retención sugerida | 7 diarios + 4 semanales + 12 mensuales |
| Cifrado | Volumen o carpeta cifrada del sistema operativo (contiene datos personales y hashes) |
| Acceso | Solo el Product Owner y quien tenga asignada la operación; nunca en Git, correo sin cifrar ni unidades compartidas abiertas |
| Borrado | Manual y deliberado; nunca automático sobre el último respaldo bueno |

---

## 9. Programación y rutina

### Programar (sin costo)

- Windows: Programador de tareas, tarea diaria a las 03:00 que ejecute el script
  con la clave de servicio en el entorno del usuario de la tarea.
- Linux/macOS: `cron` o `launchd` con la misma orden.

Si la tarea falla hay que enterarse: redirigir la salida a
`respaldo-<fecha>.log` en la carpeta de respaldos y revisarla en la rutina
semanal. Un respaldo que falla en silencio es peor que no tenerlo.

### Rutina

| Frecuencia | Tarea | Tiempo |
| --- | --- | --- |
| Diario | Respaldo automático | automático |
| Semanal | Abrir el último `VERIFICACION.txt`, confirmar `Verificación: OK` y tamaño comparable al anterior | 5 min |
| Mensual | `--restore-check` del último respaldo contra el Supabase local y guardar la salida junto al respaldo | 30 min |
| Trimestral | Revisar retención y probar una restauración real en un proyecto de ensayo | varias horas |

---

## 10. Objetivos y realidad

| Concepto | Estado |
| --- | --- |
| RPO (pérdida máxima aceptable de datos) | Desde el respaldo diario programado: hasta 24 h. Hoy, sin programación activa: **indefinido** |
| RTO (tiempo de recuperación) | Depende del tamaño de la base y de Storage; la carga de `data.sql` es el paso más lento |
| PITR | No disponible (Free). Add-on de pago en Supabase |
| Backups automáticos de Supabase | Solo en plan Pro o superior |

---

## 11. Fuentes

- `scripts/backup-supabase.mjs` (código y cabecera de uso).
- `docs/operacion/GUIA_RESPALDO_RESTAURACION_20261202.md` (procedimiento original).
- `docs/info/03_INFRAESTRUCTURA_VERCEL_RENDER_SUPABASE.md` (límites de Free).
- `docs/transferencia/CIERRE_PARCIAL_20261215.md` (políticas de Storage restauradas).
- Página pública de precios de Supabase consultada el 19/12/2026.
