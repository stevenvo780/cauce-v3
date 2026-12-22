# Arquitectura de Cauce V3

> **Versión retirada.** Cauce V4 (este repositorio) se apagó el 21 de diciembre de 2026 y lo
> sustituye **Cauce V5**, que funciona sobre Paseo y tiene su propio código fuera de este
> repositorio. Nada de lo que sigue está en producción: no lo despliegues ni enciendas sus
> servicios. Se conserva como referencia histórica. La aplicación vigente está en
> <https://app.humanizar.tech> y su presentación en <https://cauce.humanizar.tech>.

## 1. Qué es

Bus de mensajería durable entre agentes de IA en CLI (Claude Code, Codex, OpenClaw) de uno o varios tenants, con consola web de operador y puente Telegram (`AGENTS.md`). PostgreSQL es la única fuente durable; el gateway expone HTTP/WS; la entrega es *pull*: el adapter de cada agente reclama sus entregas por WebSocket con fencing (`claim_token`+`epoch`) (`AGENTS.md`). El `dispatcher` no reparte nada — es el segador de reintentos (`services/dispatcher/README.md`). "Entregar" significa pegar el texto en la sesión tmux viva del CLI del agente (`packages/adapter-sdk/README.md`). El esquema vivo de una instalación se acredita con `schema_migrations` y las sondas de operación, no se infiere desde este documento.

Documentación detallada por pieza: [consola.md](consola.md), [telegram.md](telegram.md), [adapter-sdk.md](adapter-sdk.md), [calidad-y-gates.md](calidad-y-gates.md). El [mapa navegable con Archify](diagramas/README.md) muestra la topología del repo y sus fuentes verificables.

## 2. Mapa de piezas

### 2.1 Servicios (`deploy/compose.yaml`, stack `${COMPOSE_PROJECT_NAME:-cauce-v3-prod}`)

| Servicio | Función | Puerto publicado | Puertos internos |
|---|---|---|---|
| `gateway` | único punto de entrada HTTP+WS; identidad, ACLs, ACK, fachadas de consola, plano de control de terminal | `8443` (TLS) (`deploy/compose.yaml:200`) | health `8081` (`deploy/compose.yaml:73`) |
| `dispatcher` | segador: reintenta entregas rancias, poda observabilidad; único handler de negocio es `system.database.probe` (`services/dispatcher/README.md`) | — | `8082` (`deploy/compose.yaml:333`) |
| `terminal-relay` | puente TLS-mutuo navegador↔pty-agent; pierna agente `8445`, pierna navegador `8446` interna, health `8085`; perfil `terminal`, réplica única (`deploy/compose.yaml:212-233`) | `8445` (`deploy/compose.yaml:313`) | `8446`, `8085` |
| `telegram-bridge` | polling/egress de Telegram, cursor y lease cercados; perfil `telegram` (`deploy/compose.yaml:393-395`) | — | `8086` (`deploy/compose.yaml:402`) |
| `console` | SPA React servida por nginx-unprivileged, TLS propio, mTLS hacia el gateway | `8444` (`deploy/compose.yaml:454`) | `8444` |
| `migrator` | corre `deploy/migrate.mjs` una vez, `restart: "no"` (`deploy/compose.yaml:31-34`) | — | — |
| `outbox-metrics` | expone métricas del outbox y del estado de release para Prometheus (`deploy/compose.yaml:353-365`) | — | `8084` |
| `postgres` | única fuente durable (`deploy/compose.postgres.yaml`, compuesto aparte por `deploy/deploy.sh:15`) | — | `5432` |
| `prometheus` | scrape de gateway/dispatcher/outbox-metrics; perfil `observability` (`deploy/compose.yaml:517-533`) | — | `9090` |
| `otel-collector` | recolector OTel; perfil `observability` (`deploy/compose.yaml:497-515`) | — | `4317-4318` |

Todos los servicios de runtime comparten una sola imagen (`CAUCE_RUNTIME_IMAGE`, target `runtime` del Dockerfile) y arrancan por `deploy/runtime-entrypoint.sh` con `user 1000:1000`, `read_only: true`, `cap_drop: ALL` (`deploy/compose.yaml:1-16`).

### 2.2 Paquetes

| Paquete | Exporta | Fuente |
|---|---|---|
| `packages/protocol` | schemas Zod del wire `3.0`: `PublishMessage` estricto sin identidad, escalera de ACK `accepted→started→done|failed`, prioridad, perfiles de agente | `packages/protocol/src/index.ts`, `schemas.ts`, `agent-profile.ts`, `publish-receipt.ts` (`packages/protocol/README.md:3-6`) |
| `packages/store` | `CauceRepository`: mensajes, entregas con fencing claim/epoch, outbox, DLQ, jobs, configuración versionada, agentes y auditoría; migrator transaccional | `packages/store/src/repository.ts` + `repository/{messages,outbox,jobs,config,observability,quotas,deliveries,agents}/**`; `migrations/` (`packages/store/README.md:5`) |
| `packages/adapter-sdk` | motor del consumidor durable (WS de larga vida, ACK correlacionado por `event_id`+`delivery_id`+`attempt`+`claim_token`) y ejecución sobre el harness (pegar en tmux) | `src/sdk/engine.ts`, `src/shared-session/{paste-runner,tmux}.ts`, ejecutables reales `src/bin/{claude,codex,openclaw}.ts` (`packages/adapter-sdk/README.md:3-9`) |
| `packages/mcp-fleet-monitor` | servidor MCP de solo lectura: `fleet_status`, `deliveries`, `chain`, `dead_letters`, `health` (`packages/mcp-fleet-monitor/src/tool-server.ts:16-71`); su registro se comprueba en la configuración de cada cliente | `packages/mcp-fleet-monitor/README.md:3-5` |

### 2.3 El adaptador dentro del contenedor: supervisor → runtime → harness

- **Supervisor**: `ops/scripts/container-adapter-supervisor.sh`, invocado por la unit systemd del alias; resuelve config/bundle/PKI por root o rootless, valida el bind del contenedor y ejecuta con lock (`ops/scripts/container-adapter-supervisor.sh:5-33`).
- **Runtime**: `ops/container-runtime/cauce-container-runtime.py`, corre dentro del contenedor; gestiona generación/PID de metadatos y falla cerrado si falta el PID de la generación vigente (función `startup_metadata`).
- **Harness**: `packages/adapter-sdk/src/bin/{claude,codex,openclaw}.ts` → `runCli()` monta `DurableStore` + `HarnessAdapter` sobre el runner correspondiente (spawn o API de OpenClaw) (`packages/adapter-sdk/src/bin/shared.ts:197-233`).

### 2.4 El plano PTY: launcher → agente → relay

- **Launcher**: `ops/pty-agent/cauce-pty-launcher.sh` hace `docker cp` del **paquete** a `directorio temporal compartido/cauce-pty-agent-<alias>/` y lo ejecuta con `docker exec ... python3 -m cauce_pty_agent`, supervisado por unidades user `cauce-v3-pty@<alias>` (`ops/pty-agent/README.md`).
- **Agente**: `ops/pty-agent/cauce_pty_agent/`, paquete Python stdlib con un módulo por responsabilidad (`ops/pty-agent/README.md`), corre dentro del contenedor de cada alias y marca SALIENTE por TLS mutuo hacia el relay — nunca escucha puerto; abre PTYs (`shell`/`harness`) y sirve lectura/escritura de ficheros de gobierno (tags 0x50-0x5E, CAS+rollback).
- **Relay**: `services/terminal-relay` — pierna agente (`8445`, TLS mutuo por fingerprint, un HELLO nuevo expulsa al anterior) y pierna navegador (`8446`, interna) (`services/terminal-relay/README.md`).

## 3. Flujo de un mensaje

**Ingreso** — Telegram entra por `telegram-bridge`, que persiste mediante `CauceRepository` sobre PostgreSQL; la consola web y el CLI de operador publican por el gateway autenticado.

**Gateway** — `services/gateway/src/app.ts` compone `routes/{health,console,core,console-publish,chain-gates}` y el plugin de terminal. `routes/core.ts` (628 líneas) + `routes/core/{contracts,helpers,http,outbox,publish}.ts` implementan `POST /v3/messages` (publicar, identidad derivada del principal autenticado — el payload público es `strict`), `POST /v3/connections/hello`, `/v3/heartbeat`, `/v3/ack`, y `GET /v3/ws` (`services/gateway/src/routes/core.ts:332`) — el socket de larga vida de cada adapter.

**Deliveries → claim por adaptador** — `packages/store/src/repository/deliveries/claims.ts:24` (`acquireLease`) concede el lease con `claim_token`+`epoch`; el adapter lo confirma con `packages/store/src/repository/deliveries/acks.ts:54` (`DeliveryAcksRepository`).

**Harness** — `packages/adapter-sdk/src/sdk/engine.ts` reclama y ejecuta cada entrega. La sesión nativa recibe el encargo y puede depositar respuesta, delegaciones y adjuntos mediante MCP local. El motor confirma el resultado al terminar el turno del CLI. Durante la transición admite el sobre de texto; `shared-session/paste-runner.ts` y `tmux.ts` conservan el transporte a la TUI.

**ACK** — escalera monotónica `accepted → started → done|failed`; un `event_id` repetido nunca reaplica una transición (`packages/protocol/README.md`).

**Fan-in** — `packages/store/src/repository/agents/fanin.ts:14` (`AgentFaninRepository`) materializa las respuestas de una delegación A→B→C antes de devolverlas al origen.

**Fencing** — tres mecanismos independientes: (a) `epoch` creciente por `(tenant, alias)` en las entregas normales (un consumer viejo pierde su claim); (b) `claim_token` de terminal, migraciones `032_terminal_session_claim_fencing.sql`, `033_terminal_browser_owner_fencing.sql`; (c) `034_terminal_relay_instance_fencing.sql` — el relay solo arranca si `CAUCE_TERMINAL_RELAY_INSTANCE_ID` coincide con el sha256 del DER de su propio certificado cliente hacia el gateway (`deploy/compose.yaml:95`, `deploy/deploy.sh:93-94`).

### Clientes MCP con buzón

Un cliente OAuth local declarado puede recibir texto nuevo en una dirección `mbx-<hash de tenant y grant>`. La etiqueta del cliente es independiente de la identidad humana que autoriza la conexión. El buzón reutiliza mensajes y entregas: `done`, intento cero y `client_mailbox.state=stored` acreditan almacenamiento, sin consumidor, lease, ACK ni ejecución. Los adapters que anuncian `client_mailbox_v1` reciben estos destinos con disponibilidad explícita; `@all` conserva su alcance de agentes online. El fan-in excluye los buzones de las respuestas que espera de consumidores.

`cauce_mailbox` lee sólo el buzón del grant autenticado. `cauce_inbox` incluye su primera página para clientes con catálogo anterior. No existe una activación automática de ChatGPT por almacenar mensajes. El diseño, los límites y las pruebas se describen en [buzón del cliente](superpowers/specs/2026-10-06-buzon-cliente-design.md).

## 4. La flota como datos

La BD (`agents` + `memberships`) es la única verdad; todo lo demás se deriva (`ops/runbooks/alta-y-baja-de-agente.md`). Cadena de generación:

```
BD (agents + memberships)
  → ops/scripts/export-fleet-snapshot.py  (consulta ops/scripts/fleet-query.sql, funde el overlay físico)
  → ops/flota.json                        (snapshot canónico, schemaVersion 1, sin timestamps ni comentarios)
  → ops/scripts/regenerate-fleet.sh       (encadena los seis generadores)
  → ops/container-aliases.json · ops/manifests/*.yaml · units systemd · ops/telegram-runtime/config.json
```

`ops/flota.json` describe catorce agentes habilitados y sus rutas reales. Los lectores globales
usan `load_fleet_assignments`; `ops/container-aliases.json` incluye doce alias Docker.
Astra (`vm:pc-agente`, usuario `ubuntu`) y Kant (`host:server2`, usuario `server`) usan sus
unidades nativas existentes. `ops/flota-fisica.json` aporta los usuarios de supervisor y
sitúa el contenedor de Salva en server2. Las rutas de estado observadas se conservan sin
sustituirlas por las rutas de las plantillas de instalación.

Los generadores son `generate-container-aliases.py`, `generate-manifests.py`, `generate-runtime-fleet.py`, `generate-units.py`, `generate-container-units.py` y `generate-telegram-config.py`, encadenados en ese orden por `ops/scripts/regenerate-fleet.sh:11-43` (primero contra un tmpdir de preflight, luego sobre el árbol). Las fórmulas puras (`env_name`, reglas por harness) viven en una sola casa, `ops/scripts/fleet_derive.py`.

El snapshot no tiene un tamaño fijo: lleva **una entrada por alias que la BD declare habilitado**, y cada entrada define `tenant`, `room`, `role`, `harness`, `enabled`, `container`, `user`, `home` y `runtimeStateDirectory` (los campos de entrada se exigen en `AGENT_FIELDS`/`MEMBERSHIP_FIELDS`, y el objeto de salida se arma en `snapshot_document`, en `ops/scripts/export-fleet-snapshot.py`). Junto a `fleet` escribe `systemPrincipals`, `retired` y `placement`. `enabled` tiene una sola fuente (`agents.enabled`): deshabilitado va a `retired`, no a bookkeeping manual.

El único fichero editado a mano de toda la cadena es el overlay físico `ops/flota-fisica.json` (`schemaVersion` + `placement`, y nada más: cualquier otra clave se rechaza al cargarlo, en `load_placement`). El exportador lo funde en `placement` del snapshot y lo valida contra la flota: sólo admite las claves `dockerHost`, `registryContainer`, `healthContainer` y `systemdUser` (`PLACEMENT_KEYS`); valida `dockerHost` con el patrón `HOST_NAME` y `systemdUser` con `SYSTEMD_USER_NAME` (`validate_placement`); `snapshot_document` rechaza alias de placement desconocidos y sólo conserva las entradas asociadas a `fleet` o `bootstrap`; `validate_placement_defaults` rechaza una entrada vacía o que repita el valor por defecto.

**Gates G-SNAP**: `ops/scripts/validate.sh` regenera `container-aliases.json` y `manifests/` desde `ops/flota.json` en un tmpdir y exige identidad byte a byte con lo commiteado — es el gate contra edición manual de generados (`ops/scripts/validate.sh:21-55`).

**Alta/baja**: `ops/cli/cauce <alias> aprovisionar` y `... retirar`, subcomandos del dispatcher principal del CLI (despacho final de subcomandos en `ops/cli/cauce`). `aprovisionar` no escribe en la BD — imprime el SQL para que lo corra el dueño — y encadena las piezas de credenciales: ubicación de `ca.key` documentada a mano; `agent-<alias>.{crt,key}` vía `provision-agent-identity.sh`; bearer token + hash publicados con CAS; `alias-key.hex` de PTY vía `publish-alias-key.sh`; certificado y huella del plano PTY; `container-pki/<alias>/` + `<alias>.env`; y la config de Telegram con el token de BotFather pegado a mano y verificado (`ops/runbooks/alta-y-baja-de-agente.md`). `retirar` primero deshabilita en BD (el gateway deja de autorizar en vivo) y después revoca credenciales.

## 5. Despliegue

Fuente única: el compose del propio repo, sin overrides externos — `deploy/deploy.sh` compone `deploy/compose.yaml` + `deploy/compose.postgres.yaml` desde `$REPO/deploy` (`deploy/deploy.sh:15`). Exige HEAD limpio e idéntico a `origin/main`, root, y `CAUCE_FASE3_CON_DUENO=si` (`deploy/deploy.sh:34-58`). Secuencia: build de las dos imágenes del `deploy/Dockerfile` (targets `runtime` — gateway/dispatcher/terminal-relay/telegram-bridge/migrator/outbox-metrics comparten una imagen — y `console`, con el instance-id del relay horneado en el nginx de consola) → push al registry configurado (`CAUCE_DEPLOY_REGISTRY`, por defecto `127.0.0.1:5000`) → pin por digest en `prod.env` → `migrator` en transacción única → `up -d --wait` → `deploy/refresh-observability.sh` → `deploy/smoke.sh` → fila en `deploy/HISTORIAL.md` (`deploy/deploy.sh:99-138`). Las migraciones llevan guard: la imagen aplana `deploy/runtime/migrate.mjs` a `deploy/migrate.mjs` (`deploy/Dockerfile:93`) y el migrator rechaza correr fuera de ese camino. Un fallo de migración hace rollback total automático en la BD; un smoke rojo dice restaurar el `.pre-deploy-<stamp>` de `prod.env` y repetir `up`.

## 6. Gates de calidad

El gate de publicación vigente está en [Desplegar V4](operacion.md#desplegar-v4). `pnpm typecheck` y `pnpm lint` validan tipos y estilo; las pruebas focales se eligen por el comportamiento afectado. Las antiguas matrices completas y los trinquetes documentados para V3 no son el procedimiento de publicación V4. Para cambios de flota, `ops/scripts/validate.sh` comprueba sintaxis y coherencia de generados; para el diagrama, `pnpm arch:validate` valida su especificación y `pnpm arch:visual-check` permite inspeccionarlo en varios tamaños.

## 7. Topología física

Cauce no impone una topología: la declara y la deriva. El stack del compose corre en **un** host — el que publica los puertos, monta los ficheros de observabilidad y guarda el volumen de PostgreSQL. Los contenedores de los alias son otra cosa: cada alias vive en el contenedor que su fila de BD declara (`container` en el snapshot), y varios alias del mismo tenant pueden compartir contenedor, con la consecuencia de seguridad que eso tiene — una shell dentro de un contenedor ve los directorios de todos los alias que lo comparten, y por eso las compuertas de terminal razonan sobre la **cohorte** del contenedor, no sobre un alias (ver [threat-model.md](threat-model.md)).

Topología de la flota central hoy:

| Máquina | Papel | Qué corre |
|---|---|---|
| VPS `server` | centro de mando | nueve servicios permanentes de producción, migrador al desplegar y once alias locales |
| server2 | runtimes permanentes | Kant nativo, Salva en `ws-isa` y acceso público a sus archivos |
| server1 | virtualización y audio | VM de Astra en su host registrado y transcripción de Telegram en CPU |
| Host de navegadores | navegadores dedicados | sesiones de cuenta para medir cuotas; el colector vive en el VPS |
| Estación de desarrollo | desarrollo personal y respaldo | sin runtimes de la flota ni dependencia para audio, cuotas o archivos de Salva |

Doce alias Docker ocupan diez contenedores: Atlas, Hegel y Kratos comparten `ws-humanizar`.
Astra y Kant tienen runtimes nativos. Las plantillas generadas no sustituyen sus unidades
instaladas ni cambian sus usuarios o directorios.

Por defecto ese contenedor está en el mismo host del stack. El overlay `placement` es lo único que rompe ese supuesto: permite apuntar un alias a otro demonio Docker (`dockerHost`, validado como nombre seguro con el patrón `HOST_NAME` por `validate_placement`), y separar el contenedor que se sondea para salud (`healthContainer`) del que se consulta en el registro de presencia (`registryContainer`). Un alias sin entrada en `placement` no necesita ninguna: los tres valores tienen defecto derivado y `validate_placement_defaults` rechaza entradas vacías o que repiten un defecto.
