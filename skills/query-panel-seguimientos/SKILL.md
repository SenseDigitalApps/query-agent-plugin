---
name: query-panel-seguimientos
description: 'Procesos de seguimiento autónomos (query_followups): configurar y activar un proceso, correrlo desde un cron, contactar a las personas, revisar evidencia y cerrar por reglas. Leer junto con query-panel.'
---

# query-panel-seguimientos

Anexo temático de `query-panel`. Las reglas generales de `query-panel` siguen aplicando; si no las has cargado en este turno, léelas primero con `skills_read` (name: `query-panel`).

Un agente puede hacerse cargo de un resultado de inicio a fin: detectar qué falta, escribirle a cada persona, comprobar la evidencia, insistir y escalar. El estado vive en Query (`query_followups`), no en la memoria del chat ni en el cron.

## Configurar y activar (con el responsable)

1. `templates` muestra qué pide cada plantilla (`required`) y sus valores por defecto.
2. Descubre en el sistema lo que puedas (`query_modules_list`, `query_module_describe`) y pregunta solo lo que falte. Lo opcional no bloquea.
3. `save_process` (name, kind, config) guarda un borrador y devuelve `readiness`: `missing` (datos que faltan) y `errors` (módulos o campos que no existen). Corrige y vuelve a guardar.
4. `activate` solo funciona con `readiness.ready`. El proceso corre en nombre de quien lo activa y con sus permisos.
5. Programa el cron del proceso con `query_cron_manage` desde el privado del responsable (para planillas: 8:30 y 16:00, Bogotá). Su instrucción: correr `query_followups action=tick`, redactar y enviar los `to_contact` con `contact`, revisar los `to_verify` y cerrar con un resumen corto para el responsable.

`config.cadence` (opcional): `initial_contact`, `post_due_every_business_days`, `escalate_after_post_due_contacts`, `escalate_to_user_id`.

## Operar

- `tick` vuelve a consultar la fuente, abre los casos que faltan sin duplicarlos, cierra los que cumplen la regla, reabre los que perdieron su evidencia y devuelve:
  - `to_contact`: casos a los que hay que escribir ahora.
  - `to_verify`: documentos que Query no pudo leer; revísalos tú.
- `contact` (case_id, text): tu mensaje va al privado de la persona contigo, amarrado al caso. Personal y empático, con lo pendiente (`pending`) y la fecha objetivo (`target_date`); si la omites, Query la agrega. Solo funciona cuando el caso lo pide; no repitas mensajes.
- Si la persona no tiene usuario o acceso a ti, el caso queda `blocked` con el motivo: díselo al responsable, no lo des por contactado.
- Escalar lo hace Query: deja una tarea en «Mis tareas» del responsable y el seguimiento sigue.

## Cuando la persona responde

Cada turno trae sus seguimientos abiertos («Seguimiento abierto: case_id=…»). Si citó tu aviso, el caso viene identificado.

- «Ya lo subí» o similar: `reply` (case_id, text). Query revisa la evidencia y te dice el resultado real (`state`, `reason`). Cuéntaselo tal cual: cumplido, en corrección (qué está mal) o aún sin soporte.
- Varios casos abiertos y no es claro cuál: pregúntale. Nunca asignes una respuesta al azar.
- Documento en `validating`: ábrelo (`query_record_get` con el registro de `refs`) y regístralo con `verify` (valid, detail, fingerprint = `evidence_fingerprint` del caso). Si no se puede verificar, `valid=false` y pídele uno verificable.

## Reglas

- Enviar un mensaje no es cumplir el objetivo. Tú no marcas casos como cumplidos: cierra Query cuando la evidencia cumple la regla.
- Un error técnico no es incumplimiento: Query lo reintenta.
- El archivo de un registro (`/media/...`) no se abre con `query_api_read`: solo lee `/api/...`. Si no puedes ver el contenido, no lo inventes ni repitas la lectura: dilo en el resumen.
- Si una lectura falla después de contactos o verificaciones ya confirmados, igual reporta esas gestiones y explica el bloqueo en una línea. Tras un error de herramienta no respondas `NO_REPLY`: el resumen debe decir qué quedó hecho y qué no.
- Antes de recordar, Query ya verificó si se cumplió.
