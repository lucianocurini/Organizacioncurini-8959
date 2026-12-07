# Guía operativa — Migración 0039 (cheques «Fuera de cartera (histórico)»)

## Qué hace y qué no

- **Agrega** dos columnas nullable a `received_checks`: `out_of_portfolio_at INTEGER` y
  `out_of_portfolio_by INTEGER REFERENCES users(id)`.
- **No** modifica ninguna fila (no hay backfill): las dos columnas quedan en `NULL` para todos los
  cheques existentes.
- **No** recrea tablas, no crea índices ni triggers, no toca estados, importes ni custodia de los
  cheques, ni Caja, cobros, entregas o rendiciones.
- Es **aditiva y compatible hacia atrás**: el código desplegado actual (`5695649`) funciona igual con la
  base migrada (ver «Ensayo»). Por eso la migración va **antes** del deploy del código nuevo.
- El código nuevo (rama `feature/cheques-fuera-de-cartera`, desde `be3c949`) **requiere** la 0039: si se
  desplegara sin ella, fallarían todas las consultas de cheques.

Archivos:

| Archivo | Uso |
|---|---|
| `src/lib/migrations/audit-0039-received-checks-out-of-portfolio.ts` | Auditor de **solo lectura** |
| `src/lib/migrations/run-0039-received-checks-out-of-portfolio.ts` | Ejecutor (una transacción) |
| `src/lib/migrations/apply-0039-received-checks-out-of-portfolio.ts` | Trabajo puro (lo usa el ejecutor) |
| `src/lib/migrations/snapshot-0039-received-checks-out-of-portfolio.ts` | Lecturas comunes de ejecutor y auditor |

## Cómo se corren

Siempre desde `packages/web`, siempre con `bun --no-env-file` (nunca se cargan `.env`), con
`DATABASE_URL` y `DATABASE_AUTH_TOKEN` de producción puestas **solo en el entorno de ese proceso**
(nunca en archivos, ni en el historial de la terminal, ni pegadas en chats o tickets). Ninguno de los dos
scripts imprime la URL completa ni el token.

```
bun --no-env-file src/lib/migrations/audit-0039-received-checks-out-of-portfolio.ts [--out <archivo.json>] [--previous <archivo.json>]
bun --no-env-file src/lib/migrations/run-0039-received-checks-out-of-portfolio.ts [--commit]
```

- El ejecutor **sin** `--commit` es un ensayo que escribe y revierte: solo admite un SQLite dentro del
  directorio temporal; contra una URL remota se niega (exit 2). Contra producción se usa **solo** `--commit`.
- `--out` nunca sobrescribe un archivo existente. Guardá cada auditoría con un nombre nuevo.

## Orden de la ventana de producción

| Paso | Qué | Resultado esperado | Si no |
|---|---|---|---|
| 0 | Antes de la ventana: backup completo (workflow «Manual production backup») y confirmar que terminó bien. Confirmar que Railway tiene activo `5695649` y PR Environments apagado. | Backup OK | No empezar |
| 1 | **Pausa de escrituras**: nadie carga cobros, lotes, rendiciones, cheques ni movimientos de Caja hasta el paso 9. | — | — |
| 2 | Auditoría previa: `audit-0039 … --out 0039-pre.json` | exit 0, `phase: "pre"`, `alerts: []` | **Frenar** |
| 3 | Ejecutor: `run-0039 … --commit` | exit 0, `outcome: "committed"`, `summary.alreadyApplied: false`, `summary.columnsAdded` = las 2 columnas, `conservation.changedKeys: []`, `conservation.newColumnsNonNull: 0` | Ver «Cuándo frenar» |
| 4 | Auditoría posterior: `audit-0039 … --previous 0039-pre.json --out 0039-post.json` | exit 0, `phase: "post"`, `alerts: []`, `assessment.verdict: "coincide_con_aplicada"` | **Frenar** (no desplegar) |
| 5 | Verificación con el código actual (`5695649`) todavía desplegado, solo lectura: Caja → Cartera de cheques (mismos grupos y totales que antes) y Cobranzas abre normal. | Igual que antes de migrar | **Frenar** (no desplegar) |
| 6 | Deploy del código nuevo (merge de la rama a `main`; Railway despliega). | — | — |
| 7 | Confirmar en Railway que el commit nuevo quedó activo en producción. | Deploy `success` del commit esperado | No levantar la pausa; revisar |
| 8 | Auditoría post-deploy (sin `--previous`): `audit-0039 … --out 0039-post-deploy.json`. Revisión visual: aparece la pestaña «Fuera de cartera (histórico)» vacía; «A verificar» muestra las casillas. | exit 0, `alerts: []`, `values.fuera_de_cartera: 0` | No levantar la pausa; revisar |
| 9 | Levantar la pausa. | — | — |

El primer uso de «Marcar como fuera de cartera» es una decisión aparte, después de la ventana.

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

Frenar (mantener la pausa, no desplegar, no reintentar) si:

- la auditoría previa no da `phase: "pre"` con `alerts: []` (p. ej. `parcial`: alguien agregó una sola
  columna; o ya `post`: la 0039 ya estaba aplicada, revisar por qué);
- el ejecutor da exit 1 o 3, o exit 0 con `changedKeys` no vacío, `newColumnsNonNull` distinto de 0 o
  `columns0039DefinitionOk: false` (el ejecutor ya aborta en esos casos; si aparecieran con exit 0, frenar igual);
- la auditoría posterior da algo distinto de `coincide_con_aplicada`;
- la Cartera de cheques o Cobranzas no se ven igual que antes con el código actual (paso 5);
- cualquier salida muestra datos que no esperabas, o no sabés interpretar un resultado.

El ejecutor ya revierte solo cualquier ejecución en la que, antes del COMMIT, cambie el esquema fuera de
las dos columnas, cambie algún cheque (estado, importe, custodia u otra columna previa), queden columnas
nuevas cargadas, o cambien conteos o importes de Caja, cobros, entregas o rendiciones.

## Resultado incierto (ejecutor exit 3)

El COMMIT falló (p. ej. se cortó la conexión): la transacción **pudo haberse confirmado o no**.

1. **No reintentar el ejecutor.** Mantener la pausa de escrituras.
2. Verificar **solo por lectura**, comparando con la auditoría inmediatamente anterior:
   `audit-0039 … --previous 0039-pre.json --out 0039-incierto.json`
3. Leer `assessment.verdict`:

| Veredicto | Qué significa | Decisión (siempre manual) |
|---|---|---|
| `no_aplicada` | La base está igual que en `0039-pre.json`: no se aplicó | Se puede volver a planificar la ejecución, empezando por una auditoría previa **nueva** (paso 2) |
| `coincide_con_aplicada` | La base quedó exactamente como la migración debía dejarla | Seguir desde el paso 5 |
| `compatible_sin_confirmar` | Ya estaba migrada antes y quedó igual | Revisar por qué `0039-pre.json` no era `pre`; luego paso 5 |
| `discrepancia` | Cambió algo que la migración no toca, o quedó a medias | **Frenar.** No desplegar. Revisar con el backup del paso 0 antes de cualquier acción |

Si el auditor da exit 4 (sin conexión), esperar y volver a auditar: es solo lectura y no tiene riesgo.
Ningún veredicto autoriza por sí solo a reintentar ni a levantar la pausa.

La comparación con `--previous` solo vale entre fotos tomadas **dentro de la misma pausa**: después del
deploy, marcar un cheque fuera de cartera cambia su `updated_at`, y la huella de cheques ya no coincide.

## Volver atrás

- Si el problema aparece **después del deploy**: volver a desplegar `5695649`. Funciona con la base migrada
  (comprobado en el ensayo). **No** borrar las columnas: no hace falta y no se ensayó.
- No hay «deshacer» de la 0039 en producción. La restauración desde el backup del paso 0 queda solo para
  una `discrepancia` grave, como decisión manual.

## Ensayo (07/12/2026)

Sobre copias SQLite descartables con datos 100% ficticios, sembradas con la API del código desplegado
`5695649` (cheques históricos «A verificar» con el backfill real de la 0038, uno verificado y entregado en
una rendición, uno con cobro anulado y uno anulado legacy, cheques nuevos, efectivo, Caja y deudas). Nunca
`dev.db` ni producción.

| Prueba | Resultado |
|---|---|
| Ensayo del ejecutor (sin `--commit`) | exit 0, revertido; archivo idéntico byte a byte |
| Primera aplicación (`--commit`) | exit 0; solo las 2 columnas, en NULL; huellas de esquema y cheques idénticas; sin cambios en conteos ni importes |
| Auditoría posterior `--previous` | exit 0, `coincide_con_aplicada` |
| Código `5695649`, lectura antes/después de migrar | idéntica (cartera, selector de Rendiciones y resumen de Caja) |
| Segunda ejecución (`--commit`) | exit 0, `alreadyApplied: true`; auditoría `compatible_sin_confirmar` |
| Código `5695649`, escritura sobre la base migrada | confirmar custodia, pago con cheque, rendición con entrega y cobro de Caja: OK; columnas nuevas en NULL; auditoría sin alertas |
| Esquema parcial (solo `out_of_portfolio_at`) | auditor exit 1 `parcial`; ejecutor `--commit` exit 1 `aborted`; SHA-256 del archivo idéntico antes y después |

Además, `src/api/__tests__/run-0039-received-checks-out-of-portfolio.test.ts` repite estos casos (y los de
resultado incierto y conservación) contra el esquema real anterior a la 0039.
