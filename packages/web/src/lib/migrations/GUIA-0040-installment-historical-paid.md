# Guía operativa — Migración 0040 (cuotas «Pagada (histórico)»)

## Qué hace y qué no

- **Agrega** 13 objetos, sin tocar ninguna fila existente:
  - la tabla `installment_historical_paid_events`, de auditoría y solo alta, con 2 índices;
  - la columna `policy_installments.historical_paid_event_id`, `INTEGER` nullable que referencia
    esa tabla;
  - 9 triggers:
    - la auditoría no se edita ni se borra;
    - una cuota marcada no admite cobros ni rendiciones;
    - con la marca vigente, el estado debe seguir siendo `pagada`;
    - la marca solo se limpia con un evento `revertir`;
    - la marca solo apunta a un evento `marcar` de la misma cuota;
    - ninguna cuota nace marcada.
- **No** completa datos viejos: la columna queda en `NULL` para todas las cuotas y la tabla queda vacía. Las
  cuotas que ya estaban «pagada» cargadas a mano **no** se reclasifican.
- **No** recrea tablas, no cambia estados, importes, vencimientos ni notas de las cuotas, ni toca Caja,
  cobros, cheques, entregas o rendiciones.
- Es **aditiva y compatible hacia atrás**: el código desplegado actual (`953d5c7`) funciona igual con la base
  migrada (ver «Ensayo»). Los triggers solo actúan sobre cuotas con marca, y la versión actual nunca marca
  ninguna. Por eso la migración va **antes** del deploy del código nuevo.
- El código nuevo (rama `feat/cuotas-pagadas-historico`, commit `2befaa5`) **requiere** la 0040: lee la
  columna nueva, así que si se desplegara sin ella fallarían las consultas de cuotas.

Archivos:

| Archivo | Uso |
|---|---|
| `src/lib/migrations/audit-0040-installment-historical-paid.ts` | Auditor de **solo lectura** |
| `src/lib/migrations/run-0040-installment-historical-paid.ts` | Ejecutor (una transacción) |
| `src/lib/migrations/apply-0040-installment-historical-paid.ts` | Trabajo puro (lo usa el ejecutor) |
| `src/lib/migrations/snapshot-0040-installment-historical-paid.ts` | Lecturas comunes de ejecutor y auditor |

## Cómo se corren

Siempre desde `packages/web` y siempre con `bun --no-env-file`, para que nunca se carguen archivos `.env`.
`DATABASE_URL` y `DATABASE_AUTH_TOKEN` de producción van puestas **solo en el entorno de ese proceso**:
nunca en archivos, ni en el historial de la terminal, ni pegadas en chats o tickets. Ninguno de los dos
scripts imprime la URL completa ni el token.

```
bun --no-env-file src/lib/migrations/audit-0040-installment-historical-paid.ts [--out <archivo.json>] [--previous <archivo.json>]
bun --no-env-file src/lib/migrations/run-0040-installment-historical-paid.ts [--commit]
```

- **Ejecutor sin `--commit`:** es un ensayo que escribe y revierte. Solo admite un SQLite dentro del directorio
  temporal; contra una URL remota se niega (exit 2). Contra producción se usa **solo** `--commit`.
- **`--out`:** nunca sobrescribe un archivo existente. Guardá cada auditoría con un nombre nuevo.

## Orden de la ventana de producción

| Paso | Qué | Resultado esperado | Si no |
|---|---|---|---|
| 0 | Antes de la ventana: backup completo (workflow «Manual production backup») y confirmar que terminó bien. Confirmar que Railway tiene activo `953d5c7` (o el `main` vigente sin esta función) y PR Environments apagado. | Backup OK | No empezar |
| 1 | **Pausa de escrituras**: nadie carga cobros, lotes, rendiciones, cuotas, pólizas ni movimientos de Caja hasta el paso 9. | — | — |
| 2 | Auditoría previa: `audit-0040 … --out 0040-pre.json` | exit 0, `phase: "pre"`, `alerts: []` | **Frenar** |
| 3 | Ejecutor: `run-0040 … --commit` | exit 0, `outcome: "committed"`, `summary.alreadyApplied: false`, `summary.applied` con los 13 objetos, `conservation.changedKeys: []`, `conservation.markedAfter: 0`, `conservation.eventsAfter: 0` | Ver «Cuándo frenar» |
| 4 | Auditoría posterior: `audit-0040 … --previous 0040-pre.json --out 0040-post.json` | exit 0, `phase: "post"`, `alerts: []`, `assessment.verdict: "coincide_con_aplicada"` | **Frenar** (no desplegar) |
| 5 | Verificación con el código actual todavía desplegado, solo lectura: abrir el detalle de una póliza con cuotas (mismos estados e importes que antes), Cobranzas y Rendiciones abren normal. | Igual que antes de migrar | **Frenar** (no desplegar) |
| 6 | Deploy del código nuevo (merge del PR de `feat/cuotas-pagadas-historico` a `main`; Railway despliega). | — | — |
| 7 | Confirmar en Railway que el commit nuevo quedó activo en producción. | Deploy `success` del commit esperado | No levantar la pausa; revisar |
| 8 | Auditoría post-deploy (sin `--previous`): `audit-0040 … --out 0040-post-deploy.json`. Revisión visual: un administrador ve las casillas en Cuotas; un usuario común no. | exit 0, `alerts: []`, `values.cuotas_marcadas: 0`, `values.eventos: 0` | No levantar la pausa; revisar |
| 9 | Levantar la pausa. | — | — |

El primer uso de «Marcar como pagadas (histórico)» es una decisión aparte, posterior a la ventana.

## Códigos de salida

| Script | Exit | Significado | Qué hacer |
|---|---|---|---|
| Ejecutor | 0 | Aplicado y confirmado (o ya estaba aplicado: `alreadyApplied: true`) | Seguir al paso 4 |
| Ejecutor | 1 | **Abortado antes del COMMIT**: no quedó nada escrito | Frenar. Leer `error`. No reintentar sin entender la causa |
| Ejecutor | 2 | Uso inválido o destino no permitido: no se conectó | Revisar el comando |
| Ejecutor | 3 | **Resultado incierto**: falló el COMMIT | Ver «Resultado incierto». **Nunca reintentar** |
| Auditor | 0 | Sin alertas (o veredicto distinto de `discrepancia`) | — |
| Auditor | 1 | Alertas o `discrepancia` | Frenar |
| Auditor | 2 | Uso inválido (p. ej. `--out` ya existe) | Corregir el comando |
| Auditor | 4 | Error de conexión o de consulta | Frenar; volver a auditar cuando haya conexión (es solo lectura) |

## Cuándo frenar

Frenar (mantener la pausa, no desplegar, no reintentar) si pasa cualquiera de estas cosas:

- **La auditoría previa no da `phase: "pre"` con `alerts: []`.** Por ejemplo:
  - `parcial`: alguien creó parte de los objetos, o con otra definición;
  - `post`: la 0040 ya estaba aplicada; revisar por qué.
- **El ejecutor da exit 1 o 3.** También si da exit 0 pero con algo de esto:
  - `changedKeys` no vacío;
  - `markedAfter` o `eventsAfter` distintos de 0;
  - `definition0040Ok: false`.

  El ejecutor ya aborta en esos casos; si aparecieran con exit 0, frenar igual.
- **La auditoría posterior da algo distinto de `coincide_con_aplicada`.**
- **El detalle de pólizas, Cobranzas o Rendiciones no se ven igual que antes** con el código actual (paso 5).
- **Cualquier salida muestra datos que no esperabas**, o no sabés interpretar un resultado.

El ejecutor ya revierte por sí solo, antes del COMMIT, cualquier ejecución en la que pase algo de esto:
- el esquema cambie fuera de los 13 objetos;
- algún objeto no quede con la definición exacta;
- cambie alguna cuota (estado, importe, vencimiento, nota u otra columna previa);
- quede alguna cuota marcada o algún evento;
- cambien conteos o importes de Caja, cobros, cheques, entregas o rendiciones.

## Resultado incierto (ejecutor exit 3): verificar por lectura, sin reintentar

El COMMIT falló (por ejemplo, se cortó la conexión): la transacción **pudo haberse confirmado o no**. El
ejecutor no reintenta por sí solo, y nadie debe volver a correrlo «para ver qué pasa».

1. **No reintentar el ejecutor.** Mantener la pausa de escrituras.
2. Verificar **solo por lectura**, comparando con la auditoría inmediatamente anterior:
   `audit-0040 … --previous 0040-pre.json --out 0040-incierto.json`.
   El auditor solo hace `SELECT` y `PRAGMA` de lectura. No abre transacciones ni escribe, y rechaza
   cualquier otra consulta.
3. Si el auditor da exit 4 (sin conexión), esperar y volver a correr **el auditor**: es solo lectura y repetirlo
   no tiene riesgo. Nunca volver a correr el ejecutor como forma de «verificar».
4. Leer `assessment.verdict`:

| Veredicto | Qué significa | Decisión (siempre manual) |
|---|---|---|
| `no_aplicada` | La base está igual que en `0040-pre.json`: no se aplicó | Se puede volver a planificar la ejecución, empezando por una auditoría previa **nueva** (paso 2) |
| `coincide_con_aplicada` | La base quedó exactamente como la migración debía dejarla: 13 objetos con su definición, ninguna cuota cambió, nada marcado | Seguir desde el paso 5 |
| `compatible_sin_confirmar` | Ya estaba migrada antes y quedó igual | Revisar por qué `0040-pre.json` no era `pre`; luego paso 5 |
| `discrepancia` | Cambió algo que la migración no toca, o quedó a medias | **Frenar.** No desplegar. Revisar con el backup del paso 0 antes de cualquier acción |

Ningún veredicto autoriza por sí solo a reintentar ni a levantar la pausa.

La comparación con `--previous` solo vale entre fotos tomadas **dentro de la misma pausa**. Después del deploy,
marcar o revertir cuotas cambia su estado, y la huella de cuotas ya no coincide.

## Volver atrás

- **Si el problema aparece después del deploy:** volver a desplegar `953d5c7`. Funciona con la base migrada
  (comprobado en el ensayo).
- **Si ya hay cuotas marcadas cuando se vuelve atrás:** el lápiz viejo no conoce la marca, pero la base no le
  permite cambiar el estado de esas cuotas. La pantalla vieja muestra un error genérico y **no queda ningún
  cambio parcial**. Tampoco se pueden cobrar ni rendir mientras tengan la marca. Las cuotas sin marca se editan
  igual que siempre.
- **No borrar** la tabla, la columna ni los triggers: no hace falta y no se ensayó. No hay «deshacer» de la
  0040 en producción.
- **Restaurar desde el backup del paso 0** queda solo para una `discrepancia` grave, como decisión manual.

## Ensayo (14/12/2026)

Sobre SQLite descartables con datos 100% ficticios, sembradas con la API del código desplegado `953d5c7`:
- una cuota cobrada en la oficina;
- una rendida como adeudada;
- una «pagada» con el lápiz, sin pago;
- cuotas vencidas;
- cobros en lote;
- un cobro manual de Caja.

Nunca `dev.db` ni producción.

| Prueba | Resultado |
|---|---|
| Auditoría previa | exit 0, `pre`, sin alertas |
| Ensayo del ejecutor (sin `--commit`) | exit 0, revertido; los 13 objetos validados; archivo idéntico (SHA-256) |
| Primera aplicación (`--commit`) | exit 0. Los 13 objetos; 8 cuotas antes y después, con la misma huella; esquema sin otros cambios; 0 marcadas y 0 eventos; sin cambios en conteos ni importes |
| Auditoría posterior `--previous` | exit 0, `post`, sin alertas, `coincide_con_aplicada` |
| Segunda ejecución (`--commit`) | exit 0, `alreadyApplied: true`, nada aplicado; archivo idéntico; auditoría `compatible_sin_confirmar` |
| Esquema parcial (tabla y columna, sin índices ni triggers) | Auditor exit 1, `parcial`. Ejecutor `--commit` exit 1, `aborted` («aplicada a medias»); archivo idéntico antes y después |
| Código `953d5c7` sobre la base migrada | Todo responde bien: detalle, pendientes de cobro, cuotas para rendir, resumen de Caja, cobro, cobro en lote, rendición adeudada, lápiz y anulación |
| Código `953d5c7` con una cuota marcada por la versión nueva | Lápiz con otro estado: rechazado, sin cambios parciales. Lápiz reenviando «pagada»: aceptado. Cobrar o rendir: rechazado. Cuotas sin marca: edición normal |

Además, `src/api/__tests__/run-0040-installment-historical-paid.test.ts` repite estos casos contra el esquema
real anterior a la 0040. Cubre también:
- el resultado incierto, con COMMIT fallido antes y después de confirmar;
- la conservación: cualquier cambio fuera de la 0040 revierte todo;
- los destinos rechazados;
- las alertas del auditor después del deploy.
