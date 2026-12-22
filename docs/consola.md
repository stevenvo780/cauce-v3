# Consola web del operador

> **Versión retirada.** Cauce V4 (este repositorio) se apagó el 21 de diciembre de 2026 y lo
> sustituye **Cauce V5**, que funciona sobre Paseo y tiene su propio código fuera de este
> repositorio. Nada de lo que sigue está en producción: no lo despliegues ni enciendas sus
> servicios. Se conserva como referencia histórica. La aplicación vigente está en
> <https://app.humanizar.tech> y su presentación en <https://cauce.humanizar.tech>.

SPA React 19 + Vite destinada al operador del sistema. Se sirve en el mismo origen y consume exclusivamente las rutas `/v3/console/*` y `/v3/status` del gateway — no es un consumidor de entregas y no almacena estado duradero. La sesión se gestiona mediante la cookie `__Host-cauce_session`, emitida externamente; el navegador no guarda tokens ni identidad.

Véase [arquitectura.md](arquitectura.md) para el contexto general del sistema.

## Enrutamiento

No utiliza `react-router`. El enrutamiento (`matchRoute`, `ROUTE_TABLE`, `ROUTE_ALIASES`) vive en `src/App.tsx`; `src/router.ts` aporta sólo la navegación (`navigate`, `redirect`, `onNavClick`) que `App.tsx` consume, no el enrutamiento en sí.

## Vistas

| Directorio | Función |
|---|---|
| `features/live/` | Oficina en `/live` (`data-objeto-principal="oficina"`): campus, veredicto y plano. El cajón de contexto tiene Perfil, Ficheros, Directiva, Historial, Git y Versiones y aplicación; el manual se edita en Ficheros y Directiva lo muestra en solo lectura |
| `features/messages/` | Chat: conversaciones y única superficie de publicación durable |
| `features/deliveries/` | Política canónica de estados y ejecución segura de comandos sobre entregas |
| `features/queues/` | Colas y DLQ: pestañas **Entregas** (**Replay**, **Cancelar**) y **DLQ operativo** (**Cerrar sin replay**); enlace `/queues?delivery=<uuid>` |
| `features/observability/` | **Señales y auditoría**, con pestañas **Señales y relays** y **Auditoría** |
| `features/config/` | Ajustes: General, Espacios y salas, Agentes, Computadoras, Arneses, Acceso y roles y Avanzado. La ficha del agente usa Estado, Ajustes, Ejecución, Ampliaciones y Grupos |
| `features/accounts/` | Cuentas: Inventario y Asignaciones. Mis cuotas (`/my-quotas`): saldo por cuenta y acceso al login de proveedor |
| `features/auth/` | Acceso: modo contraseña con `POST /v3/auth/login`, o navegación a `/v3/auth/login` en OIDC/redirección. No hay ruta de consola `/login` |
| `features/audit/` | Visor de eventos de auditoría, montado en Señales y auditoría |
| `features/terminal/` | Terminal interactiva vía xterm.js (ver abajo). El objeto principal es `data-objeto-principal="escenario"` |
| `features/help/` | **Ayuda y documentación** en `/ayuda`: qué contesta cada vista, qué significa cada estado de la flota y los atajos; el índice se deriva de `NAV_ENTRIES` |

Rutas del menú (`NAV_ENTRIES` en `console/src/nav.ts`, páginas en `PAGES` de `console/src/App.tsx`): `/messages` Chat, `/live` Oficina, `/accounts` Cuentas, `/my-quotas` Mis cuotas, `/queues` Colas y DLQ, `/observability` Señales y auditoría, `/config` Ajustes, `/terminal` Terminal y `/ayuda` Ayuda. La raíz (`/`) redirige a Chat; no hay una vista Dashboard. Alias útiles: `/office` → `/live`, `/quotas` → `/my-quotas`, `/audit` → `/observability`. El detalle histórico `/fleet/<tenant>/<alias>` redirige a la terminal.

## Armazón de página

`components/ui.tsx` exporta `PageHeader` con antetítulo, título, ayuda y acciones. No existe una
primitiva `PageShell` ni una propiedad `kind` que clasifique el cuerpo de cada página.

- `PageHeader` ocupa el ancho del contenido y permanece en el flujo normal: no declara posición
  `sticky` ni un fondo `--bg`. Por debajo de 640 px pasa a una sola columna.

`/messages` mide el viewport en `features/messages/use-conversation-viewport.ts` y establece
`--messenger-viewport-height`, `--messenger-top` y `--messenger-navigation-height`.

## Tema de la consola

`components/ThemeControl.tsx` vive en la barra superior y ofrece tres rótulos: **Sistema**,
**Claro** y **Oscuro** (identificadores `sistema`, `claro` y `oscuro`). `claro` y `oscuro` estampan `data-theme="light"` o `data-theme="dark"` en
`<html>`; `sistema` **retira** el atributo y devuelve la decisión a `prefers-color-scheme`.

La paleta se declara por tres caminos en `styles/theme.css`: la clara en el `:root` desnudo —ningún
color tiene su única definición dentro de una media query— y la oscura dos veces con los mismos
valores, una para la preferencia del sistema (`:root:not([data-theme="light"])`) y otra para el
atributo forzado (`:root[data-theme="dark"]`). `theme-contrast.test.ts` lee los tres
caminos y exige en todos el mismo juego de tokens y contraste AA.

La elección se recuerda en `localStorage` bajo la clave `cauce.tema`, y cada lectura y cada
escritura van en `try/catch`: una ventana privada lanza en todo acceso al almacenamiento y el tema
no puede ser el motivo de que la consola no pinte. Es la **única excepción** del validador
`ops/scripts/validate-console-browser-storage.mjs`, acotada a `ThemeControl.tsx` —y a su test—, al
arranque `public/tema.js` y a esa clave. Lo que la prohibición protege es otra cosa: identidad,
semántica de mensaje y material de idempotencia duraderos en el navegador. El nombre de un tema no
es ninguna de las tres.

El tema forzado tiene que estar en `<html>` **antes del primer pintado**, o el operador ve un
destello del tema contrario. Eso lo hace `public/tema.js`, que `index.html` carga con
`<script src="/tema.js"></script>` delante del paquete: es un **fichero del mismo origen y no un
bloque en línea** porque la consola sirve `script-src 'self'`, que jamás ejecuta script inline —un
`<script>` incrustado no correría en producción y además dispararía una violación de CSP en cada
carga. Marca también el `<meta name="theme-color">` que toca, para que la barra del navegador
acompañe al tema forzado. La clave y los tres nombres están repetidos ahí porque el arranque no
pasa por el bundle; `src/tema-bootstrap.test.ts` importa `CLAVE_TEMA` y `TEMAS` de
`ThemeControl.tsx`, lee `public/tema.js` y se pone rojo si las dos copias divergen.

## Pliegue: qué se ve sin hacer scroll

Cada vista declara su **objeto principal** con `data-objeto-principal`. En `/live` es la oficina
(`oficina`): el campus, el HUD «Veredicto de la flota» y el refresco **2 s**, **5 s**, **15 s** o
**En pausa**. En un ancho estrecho el panel lateral se pliega con **Ocultar panel** y **Mostrar panel**,
y el filtro de estados con **Estados**. El hilo de `/messages` es `hilo` y la terminal es `escenario`.
El detalle de un mensaje sigue el corte `max-[1100px]` / `min-[1101px]` (`MessageDetail.tsx`).
`GET /v3/console/messages/:id` abre una línea que la sala ya te muestra si tu sesión es la humana que la inició, en el mismo tenant. Cubre una copia de un lote de consola y un aviso proactivo de Telegram (`origin.metadata.proactive`). Otra persona del mismo alias, otra sala y otro tenant reciben HTTP 404 `not_found`. La respuesta no trae el texto y no usa `forbidden`, para no confirmar que el mensaje existe.
El gate histórico de maquetado (`qa/layout-gate.mjs`, más abajo) mide que ese objeto quede sobre el
pliegue; la tira de tabla de flota a 1101 px ya no es la maquetación de `/live`. Ese recorrido es
referencia histórica y no el gate de publicación de V4.

## Autoridades únicas de escritura

Cada entidad operativa tiene una sola superficie de mutación. Las demás vistas pueden proyectar el
mismo dato para dar contexto, pero sólo enlazan a su autoridad:

- `/live`, pestañas **Perfil** y **Ficheros**: perfil canónico y manual del arnés del agente;
- `/accounts` (**Cuentas**): **Inventario** y **Asignaciones** para administrar las cuentas y qué agentes las usan;
- `/my-quotas` (**Mis cuotas**): única vista del saldo por cuenta. Registrar, editar o borrar la cuenta lo hacen el dueño de la empresa o un administrador de plataforma; un administrador de la empresa inicia sesión en el terminal web del proveedor y actualiza el entorno. La barra de vida de esa cuota está en la ficha, la oficina y el campus;
- `/messages/:tenant/:alias`: redacción y publicación durable;
- `/queues?delivery=:id`: replay, cancelación y resolución de DLQ;
- `/config`: topología, registro de agentes, computadoras, políticas y revisiones; no acepta
  contextos ni recursos del pool de cuentas;
- `/terminal/:tenant/:alias`: PTY, transcript y ACK en lectura. La ruta histórica
  `/fleet/:tenant/:alias` redirige a este detalle canónico.

La política de los ocho estados de entrega vive en `features/deliveries/delivery-policy.ts`; los
rótulos, tonos, filtros y acciones no mantienen listas paralelas. Los comandos operativos validan
el recibo exacto y releen la cola ante una respuesta incierta antes de afirmar éxito.

## Contexto y ficheros de gobernanza

El drawer de `/live` separa ambos flujos de edición: la pestaña **Perfil** contiene el perfil
canónico y **Ficheros** contiene el manual ajeno al perfil:

- el perfil canónico (`purpose`, `role_summary`, `human_brief`, responsabilidades, restricciones,
  herramientas declaradas y reglas operativas), leído y escrito mediante
  `GET|PUT /v3/console/tenants/:t/agents/:a/perfil`;
- el texto manual ajeno al perfil, leído y escrito mediante
  `GET|PUT /v3/console/tenants/:t/agents/:a/documents/directive/content`.

Ambas escrituras ya tienen rutas en el gateway y requieren hechos medidos del runtime, control de
acceso y ACK verificable. El perfil usa revisión esperada y se aplica como lote. El manual usa
`expected_sha` —o `create_if_absent` para un fichero realmente ausente— y rechaza el conflicto si
otro operador escribió primero.

Los bloques delimitados por los marcadores reservados `<!-- CAUCE:CONTEXTO-FIJO ... -->` /
`<!-- CAUCE:FIN-CONTEXTO-FIJO -->` y `<!-- CAUCE:PERFIL ... -->` /
`<!-- CAUCE:FIN-PERFIL -->`, junto con `<!-- CAUCE:REVISION-PERFIL ... -->`, pertenecen al perfil
canónico. El PUT manual conserva esos bloques y rechaza cualquier intento de modificarlos,
retirarlos o introducir nuevos marcadores `CAUCE`; el texto libre de fuera sigue siendo editable.
Así el editor manual no se convierte en una segunda vía para cambiar el perfil.
Si el fichero contiene un marcador `CAUCE` de una versión que el gateway todavía no conoce, la
edición falla cerrada hasta actualizarlo. En documentos CRLF, la consola restaura ese mismo estilo
de salto antes del PUT para no alterar los bloques por la normalización propia de `<textarea>`.

`Ficheros` lista rutas derivadas de hechos medidos y muestra únicamente contenido permitido. Con
permiso `config.write`, el manual (`directive`) se puede editar como borrador y aplicar; los demás
ficheros accesibles siguen en modo de sólo lectura. Configuraciones sensibles, credenciales,
directorios y memoria viva permanecen fuera de la escritura web.

El campo `tools` del perfil sólo declara herramientas en el contexto. No concede permisos, no
habilita binarios ni configura MCP; las capacidades acreditadas proceden del runtime y la
autorización efectiva de membresías, `role_policies`, ACL y RBAC.

La aplicación canónica por lote existe para Claude, Codex y OpenClaw. Hermes sólo puede ofrecer el
manual que su runtime mida; no se presenta como compatible con ese lote. OpenCode no pertenece al
juego de arneses soportado y la consola no ofrece una edición ficticia para él.

### Qué enseña el cajón sobre el contexto

- **Ubicación medida frente a declarada.** El pie de la directiva ya no presenta
  `agents.container_name` ni `agents.home_directory` como la ubicación del alias: son columnas
  declaradas, y `docs/directiva-ficheros-del-agente.md` §3 explica por qué el resolutor no se fía de
  ellas. El `$HOME` y el arnés salen de la medición del contenedor, y sólo cuando el mapa de ficheros
  llega con `facts_source: measured`; con `registry` o `database` las rutas están deducidas de esas
  mismas columnas y no cuentan como medición. Cuando lo declarado y lo medido difieren se muestran
  los dos, «declarado X · medido Y», porque esa discrepancia es justo el diagnóstico que hace falta
  para no editar el fichero equivocado. Si no hay hecho medido dice «desconocido» con esa palabra y
  no rellena con un valor plausible: un `$HOME` que encaja en casi todos los alias es el que engaña
  precisamente en el que rompe la regla. Ninguna ruta publica el nombre medido del contenedor (la
  directiva trae un identificador hexadecimal de Docker, que no sirve para contrastarlo con el nombre
  declarado), así que se muestra rotulado como declarado y con la medición desconocida. El mapa
  de ficheros sólo se pide al desplegar el pliegue: abrir el modal no dispara esa lectura ni deja
  filas de auditoría de denegación.
- **Motivo tecleado.** Guardar el perfil, guardar un fichero de gobierno y recargar el contexto
  exigen un motivo escrito a mano de 8 a 280 caracteres, con los mismos topes que el gateway
  (`writable_requires_attribution` y `invalid_reason` se explican en castellano); el botón queda
  deshabilitado hasta que el motivo es válido, y el escrito antes de restaurar una revisión se
  vacía para que la fila de auditoría no describa otra acción.
- **Recargar contexto.** Cuando el perfil queda en `pending_session_refresh` o `drifted`, el aviso
  deja de ser sólo texto: ofrece «Recargar contexto», que reescribe y vuelve a medir los ficheros y
  presenta el resultado tipado (estado, evidencia y, por documento, sha antes y después). No
  reinicia la TUI, y si hay entregas en vuelo la confirmación las nombra.
- **Aviso de contaminación.** Si el veredicto llega contaminado —dos alias compartiendo fichero—
  el cajón lo pinta destacado con el motivo y el alias dueño del bloque ajeno, y deja el guardado y
  la recarga deshabilitados mientras dura la cuarentena, en vez de dejar que el operador lo
  descubra por un 409.
- **Reconciliar una expectativa divergente.** Para Claude y Codex, si el único motivo es
  `expectation_sha_mismatch`, la pestaña **Perfil** permite preparar una vista previa y autorizar
  explícitamente conservar el exterior sin cambios. La vista muestra huellas, no acredita revisar
  su contenido.
  Los POST `context/reconcile/preview` y `context/reconcile/apply` exigen identidad de operador
  atribuida, permiso de control y motivo; la aplicación compara revisión, generación y huellas
  exactas, rechaza trabajo en vuelo y sólo regenera el bloque gestionado. Auditoría durable antes
  del efecto, ACK y lectura posterior preceden al registro de la expectativa y del historial.
  El resultado es `pending_session_refresh`, no adopción por el modelo. Un efecto incierto exige
  volver a medir; nunca se presenta como una escritura que no ocurrió.
- **Historial y diff.** La pestaña **Historial** muestra revisiones de `agent_profile_revisions` y
  `agent_document_revisions`, y compara revisiones del perfil (los siete campos) y del manual
  (sha y bytes; el cuerpo no se guarda). La restauración del perfil carga sus siete campos en un
  borrador de **Perfil**; la escritura posterior sigue la vía canónica con CAS, motivo y ACK.
- **`written_pending_session`.** El PUT del manual responde escrito en disco, no leído por el
  proceso. El editor del manual pinta ese estado con el mismo vocabulario que el perfil usa para
  `pending_session_refresh`, sin inventar uno paralelo.
- **La hoja de ruta no viaja en el bundle.** El pliegue «Lo que todavía no se puede desde aquí»
  nombra los dos huecos —herramientas y prompts— y remite a `docs/roadmap.md`, sección «Capas
  pendientes del contexto», en lugar de llevar su prosa dentro de la SPA.

## Cliente API

`src/api/client.ts` — cliente HTTP tipado con control de timeout y soporte de cancelación. El contexto se provee mediante `src/api/context.tsx` y el hook `src/api/use-resource.ts`.

El shell mantiene una sola lectura compartida de `/v3/console/access` mediante
`src/api/console-access.ts`; navegación y vistas consumen el mismo `Resource` y no consultan los
permisos por separado. Del mismo modo, `features/terminal/relay-status.ts` es la única autoridad de
la capacidad del relay para la navegación y la Terminal. Los `Boundary` de ambos módulos existen
únicamente para montar componentes de forma aislada en tests.

## Computadoras y agentes

`/config?seccion=computadoras` es el registro de las computadoras donde viven los agentes
(`fleet_hosts`). La sección ofrece **Registrar computadora**, editar, habilitar o deshabilitar, y
**Eliminar** (`/v3/console/fleet/hosts`, con CAS por `expected_version`). Conectar e instalar el
ejecutor es **Conectar un ordenador** y **Añadir ordenador** en la misma sección; el procedimiento
está en [ordenadores](v4-ordenadores.md). Registrar una computadora aquí no instala el ejecutor.

`GET /v3/console/fleet/operations/recent?limit=N` (por defecto 50, máximo 200) lista las operaciones de
flota más recientes sin nombrar un destino, para alcanzar una operación fallida cuyo destino ya fue
purgado. Exige el mismo permiso `control` y la misma autoridad humana de lectura que el listado por
destino, y devuelve la misma forma pública, de más nueva a más antigua (`created_at`, luego `id`).
Una autoridad de empresa o de plataforma ve las operaciones de la empresa activa. Un alcance de un
solo espacio ve solo las de su `tenant_id`. La consulta filtra por `company_id` y no devuelve
operaciones de otra empresa (`packages/store/src/repository/fleet-operations.ts`, `listRecent`).

El estado de cada computadora es el del controlador de flota cuando reportó hace menos de 90 s. El
controlador lo reescribe cada 30 s. Sin ese reporte, el estado se deriva de los arriendos de sus agentes.
Solo una computadora deshabilitada o reportada caída por el controlador bloquea operaciones de flota
sobre ella (`409 host_unavailable` en `create`, `update` y `start`). La caída derivada de arriendos es
informativa: marca sus agentes como «Deshabilitado: computadora sin conexión» sin bloquear su
arranque, porque un agente detenido tampoco tiene arriendo. Una computadora caída no detiene al
resto: el controlador aísla cada canal SSH y reintenta solo el suyo, el bus aparca las entregas de
sus agentes y el smoke la informa como AVISO.

**Añadir agente** crea el registro con su computadora y, opcionalmente, su sala inicial. La baja de
un agente con ejecución está en su ficha, en **Estado**: **Retirar o eliminar…**, y en el diálogo
**1. Retirar** y **2. Eliminar definitivamente**. Sin entorno, **Ir a eliminar…** abre **Ajustes** y
**Eliminar registro**. Si ya está retirado, el botón es **Eliminar definitivamente…**. Pasos:
[guía](v4-guia.md#editar-detener-o-eliminar-un-agente).

## Favoritos y apariencia de agentes

Contrato del gateway (`services/gateway/src/routes/console/agent-preferences.ts`, tablas de la
migración 047, esquemas en `@cauce/protocol/agent-preferences`):

- `GET /v3/console/agent-preferences` → `200 { favorites, appearances }`. Basta permiso `read`.
  `favorites` son los de la persona de la cookie (`console_users.id`), no los del alias técnico
  compartido; una identidad sin sesión de persona recibe `favorites: []`. `appearances` es común a
  todas las personas. Ambas listas aplican la misma regla de destino que
  `authorizeAgentTarget(..., 'read')`, la que también usan las mutaciones: tenant destino
  habilitado y, para otro tenant, arista ACL habilitada con `allow_read` entre tenants habilitados
  con un extremo hub. Un agente que no se puede leer no aparece ni se puede marcar.
- `PUT|DELETE /v3/console/favorites/:tenant/:alias` → `204`, idempotentes. Exigen sesión de persona
  con contraseña; sin ella responden `401 { error: "unauthorized" }`, como `PATCH /v3/auth/profile`.
  `PUT` exige que el agente sea legible (`404` si no) y respeta el tope de 200 favoritos por persona
  (`409 { error: "favorite_limit_reached", limit: 200 }`); volver a marcar uno existente no cuenta.
  Al llegar al tope, los favoritos guardados que la persona ya no puede leer (arista revocada,
  tenant deshabilitado) se borran antes de contar, porque la consola no puede mostrarlos ni
  quitarlos. `DELETE` no exige visibilidad, así que también borra un favorito oculto.
- `PUT /v3/console/agents/:tenant/:alias/appearance` con
  `{ glyph, hue, style, expected_revision }` → `200` con la apariencia guardada. Exige rol operador
  con `control` (el mismo `config.write` que anuncia `/v3/console/access`) y control sobre el
  agente destino: `authorizeAgentTarget(..., 'configure')`, que pide `allow_control` en la arista
  como cualquier otra mutación por agente pero admite un agente deshabilitado, porque la apariencia
  no llega a su runtime. Si el actor puede leer el agente pero no controlarlo responde
  `403 { error: "forbidden" }`; si ni siquiera lo puede leer, `404 { error: "not_found" }`.
  `glyph` es `null` o un único grafema de hasta 16 unidades UTF-16 cuya base es una letra, un dígito
  o un emoji (pictográfico o indicador regional), con como mucho 3 marcas combinantes. Se rechazan
  los caracteres invisibles e ignorables (rellenos Hangul, U+034F, espacios, controles, bidi); solo
  se admiten ZWJ y selectores de variación dentro de un emoji, los keycaps (`#️⃣`, `1️⃣`) y las
  banderas de subdivisión con caracteres de etiqueta (Inglaterra, Escocia, Gales). `hue` es `null`
  o un entero 0..359; `style` es `orb`, `aurora`, `pulse` o `pixel`. `expected_revision: null`
  crea; un entero aplica concurrencia optimista. Ambos conflictos responden
  `409 { error: "revision_conflict", current_revision }`. Reenviar los mismos valores con la
  revisión vigente devuelve la apariencia guardada sin subir la revisión ni auditar.
- `DELETE /v3/console/agents/:tenant/:alias/appearance?expected_revision=N` → `204`, misma autoridad
  y la misma concurrencia optimista; `expected_revision` es obligatorio.

Las mutaciones pasan por la guardia de mismo origen y por el token CSRF de la sesión, como el resto
de `/v3/console/*`. Cada cambio de apariencia deja una fila `agent_appearance.set` o
`agent_appearance.reset` (`decision: allow`) en `audit_events`, y cada intento rechazado por
destino oculto, falta de control o conflicto de revisión deja una fila `agent_appearance.denied`
(`decision: deny`, con `reason`). La fila va a nombre del actor (`tenant_id` y `actor_alias` del
alias técnico, más el `human_subject` de la persona); el agente afectado viaja en
`metadata.target_tenant` y `metadata.target_alias`. No se usa el tenant destino como `tenant_id`
porque la lectura de auditoría filtra por la pareja `(tenant_id, actor_alias)` y atribuiría el acto
a un alias homónimo del tenant destino. `updated_by` es el nombre visible de la persona
(`operator_profile.display_name`), que cada persona elige y no es único: sirve para mostrar, no
para atribuir; la atribución fiable es el `human_subject` de la fila de auditoría. Los favoritos
son preferencia personal y no se auditan.

## Terminal interactiva

`src/features/terminal/pty-session.ts` gestiona la sesión WebSocket en el mismo origen, que el gateway proxea hacia `terminal-relay`. Véase [terminal-pty.md](terminal-pty.md) y [services/terminal-relay/README.md](../services/terminal-relay/README.md).

Con un agente elegido, esa página muestra **Reiniciar agente**. El mismo botón está en la hoja del agente de Oficina, no en la ficha de Ajustes. Consulta la conversación y, si se puede reanudar sin entregas en vuelo, pide **Confirmar reinicio y reanudar**. El procedimiento está en la [guía](v4-guia.md#recuperar-la-tui-tras-un-ctrlc).

**Concesiones de terminal** está en **Ajustes → Acceso y roles**. El panel solo se muestra a un dueño, un administrador de la empresa o un administrador de plataforma, y solo cuando el relé está en estado `available`. Si falta la autoridad, o el relé se está comprobando o no está disponible, el panel no aparece. Modos y unión con `grants.json`: [terminal-pty.md](terminal-pty.md).

El contenedor de `TerminalPageContent` usa `h-dvh`; hasta 760 px de ancho usa
`h-[calc(100dvh-56px-env(safe-area-inset-bottom))]`. No calcula un techo de altura en runtime ni
fija un mínimo de 430 px. La columna de flota se pliega a una tira de iconos con un
botón nombrado que declara `aria-pressed` y `aria-controls` —no `aria-expanded`: plegada la lista
sigue renderizada y enfocable, y decir que está colapsada sería mentirle al lector de pantalla.

### Tomar y devolver el teclado de una TUI

Sobre una TUI de sólo lectura (`harness`) la consola sólo mira. Para **teclear** hace falta el modo
`harness_rw`, y `src/features/terminal/ControlDeTui.tsx` es todo el flujo:

- **El botón existe sólo si el gateway dice que se puede.** La condición es `writable_modes` de
  `/targets`, nunca que `harness_rw` aparezca en la lista de modos: la consola no deduce qué es
  escribible a partir de un nombre.
- **La apertura y la toma no piden justificación.** La sesión y la toma conservan la identidad
  atribuida de la persona, los permisos vigentes y su auditoría.
- **La consecuencia está en pantalla antes de escribir nada:** mientras alguien tiene el control,
  el bus **no le entrega mensajes a ese alias**; quedan en cola y salen en orden al devolverlo.
- **La toma se envía cuando la sesión escribible ya está atada por el relay**, no al pedirla: un
  arriendo sobre una sesión que todavía no se consumió no tendría a quién callar.
- **Devolver siempre está a mano** y sobrevive a un error. También se dispara solo al desmontar el
  panel y en `beforeunload`: un arriendo que sobrevive a la pestaña es lo que deja a un agente
  callado. Si el relay cierra con `4410` el control ya no es tuyo, y la consola lo dice en
  castellano en vez de fingir una devolución que no ocurrió.

El porqué de cada una de esas reglas está en
[ADR-009](adr/009-control-de-tui-desde-la-consola.md), y el runbook operativo —compuertas,
interruptores, arriendo y grabación— en el §4 de [terminal-pty.md](terminal-pty.md).

## Comprobación visual V3 (histórica)

`qa/layout-gate.mjs` (ejecutar con `pnpm qa:layout`): lanza la consola con mocks y recorre con
Chromium las diez rutas declaradas en `ROUTES` —`/`, `/live`, `/accounts`, `/messages`, el hilo
`/messages/<tenant>/<alias>`, `/queues`, `/observability`, `/config`, `/terminal` y `/ayuda`— más
los dos estados del cajón de `/live`, a 360/760/1100/1440/1920/2560 px sobre una ventana de 1000 px
de alto. El hilo se mide aparte porque en `/messages` a secas no hay conversación abierta y el
objeto principal de esa vista sólo existe con una.

Mide el desperdicio horizontal (ancho útil, hueco lateral, desborde, recorte con y sin alcance de
teclado), la accesibilidad de la nav (enlaces sin nombre, rótulos solapados, portadores pequeños) y
el desperdicio vertical: `foldDesaprovechado` —la banda muerta bajo lo último realmente pintado
dentro de `main`, no bajo la caja que un `<details>` plegado sigue reportando—, `objetoPrincipalTop`
y `objetoPrincipalBajoElPliegue`, más las `pantallas` de scroll de cada ruta. Línea base en
`qa/layout-baseline.json`. Este es el recorrido de maquetado de V3, conservado como referencia histórica;
sus trinquetes no son el gate de publicación actual. Para publicar V4, usa
[Operación](operacion.md#desplegar-v4). La herramienta visual requiere
`npx playwright install chromium`.

## Despliegue

Dockerfile genera una SPA estática servida por nginx-unprivileged. TLS con certificado propio, mTLS hacia el gateway. El contenedor se ejecuta sin root y con filesystem de solo lectura.

## Tests

La consola mantiene tests Vitest + jsdom, sin fijar en esta guía un conteo que envejece con cada
regresión nueva:

```bash
pnpm --filter @cauce/console test
```

## Restricciones clave

- La consola **no importa** paquetes `@cauce/*` — está desacoplada en la frontera HTTP.
- Sin almacenamiento de tokens ni identidad en el navegador:
  `ops/scripts/validate-console-browser-storage.mjs` prohíbe `localStorage`, `sessionStorage`,
  IndexedDB, `caches` y `document.cookie` en `console/src` y en `public/tema.js`, con la única
  excepción de la clave `cauce.tema` del control de tema. Lo demás vive solo en memoria mientras la
  consola está abierta: los borradores de conversación (`features/messages/conversation-drafts.ts`, pueden
  contener texto clínico) y el diagnóstico de conexión (`api/connection-diagnostics.ts`). Recargar la
  pestaña los descarta.
- CSP estricta: `script-src 'self'`, `style-src 'self'`; únicamente `style-src-attr 'unsafe-inline'` para la geometría de xterm.
