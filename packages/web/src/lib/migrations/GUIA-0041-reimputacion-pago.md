# Guía operativa — Migración 0041 y reimputación puntual de un pago

## Qué hace y qué no

**Migración 0041** (aditiva, sin tocar ninguna fila existente). Agrega 5 objetos:
- la tabla `payment_imputation_corrections`, un registro de solo alta: quién autorizó, cuándo, el motivo, el
  pago, el lote, la póliza, las cuotas de origen y destino, el importe y el estado de cada cuota antes y después;
- 1 índice por pago;
- 3 triggers:
  - el registro no se edita;
  - el registro no se borra;
  - un evento solo se inserta si el pago **ya** apunta a la cuota destino.

La aplicación no lee ni escribe esta tabla. Por eso la 0041 es compatible con el código desplegado, antes y
después del merge, y el orden de despliegue no importa. Lo único que la necesita es la herramienta de corrección.

**Reimputación** (`src/lib/corrections/run-reimputacion-pago.ts`): en **una sola transacción**
1. valida todos los resguardos dentro de la transacción;
2. mueve `payments.installment_id` del pago, de la cuota origen a la destino;
3. recalcula el estado de las dos cuotas con la regla estándar;
4. registra el evento en `payment_imputation_corrections`;
5. verifica que no cambió nada más.

Si cualquier paso falla, incluido el registro del evento, se revierte **todo**: el pago no se mueve.

No cambia importe, fecha, lote, medios, rendición, asignaciones, Caja, cheques ni cuenta corriente. **No** relaja
ninguna regla: la aplicación sigue rechazando cambiar la cuota de un pago de lote o rendido (`PUT /payments` → 409).

**Resguardos** (si alguno falla: exit 1 y no se escribe nada):

| Sobre | Condición |
|---|---|
| Registro | La migración 0041 está aplicada |
| Autorización | Un administrador activo (`--authorized-by`) y un motivo no vacío, de hasta 500 caracteres, leído de un archivo |
| Pago | Confirmado, del lote, de la póliza y vinculado a la cuota origen; no es de contado; sin período ni vencimiento propios; importe igual a `--amount-cents` |
| Lote | Confirmado y sin titular de cuenta |
| Importes | Las dos cuotas de la misma póliza, con el mismo importe que el pago |
| Cuota destino | Sin pagos (salvo anulados), sin rendir, sin ítems de rendición como cuota, sin marca «Pagada (histórico)», no duplicada ni no exigible |
| Cuota origen | Su único pago es este; no está rendida como cuota y no tiene marca histórica |
| Otros vínculos | Sin recargo Pronto Pago del pago, sin movimientos de cuenta vinculados y sin financiación de titular |

La cuota destino puede estar «pagada» **solo** si no tiene ningún respaldo: es la excepción puntual de este caso.
Su estado no se cambia antes; el recálculo la deja «pagada», respaldada por el pago movido.

Archivos:

| Archivo | Uso |
|---|---|
| `src/api/migrations/0041_payment_imputation_corrections.sql` | Migración |
| `src/lib/migrations/audit-0041-payment-imputation-corrections.ts` | Auditor de la 0041, **solo lectura** |
| `src/lib/migrations/run-0041-payment-imputation-corrections.ts` | Ejecutor de la 0041 (una transacción) |
| `src/lib/corrections/audit-reimputacion-pago.ts` | Auditor de la corrección, **solo lectura** |
| `src/lib/corrections/run-reimputacion-pago.ts` | Ejecutor de la corrección (una transacción) |

## Cómo se corren

Siempre desde `packages/web` y con `bun --no-env-file`. `DATABASE_URL` y `DATABASE_AUTH_TOKEN` van solo en el
entorno de ese proceso. Ningún script imprime la URL completa, el token, nombres ni el motivo.

```
bun --no-env-file src/lib/migrations/audit-0041-payment-imputation-corrections.ts [--out <a.json>] [--previous <a.json>]
bun --no-env-file src/lib/migrations/run-0041-payment-imputation-corrections.ts [--commit]
bun --no-env-file src/lib/corrections/audit-reimputacion-pago.ts --payment <id> --batch <id> --policy <id> --from <id> --to <id> [--out <a.json>] [--previous <a.json>]
bun --no-env-file src/lib/corrections/run-reimputacion-pago.ts --payment <id> --batch <id> --policy <id> --from <id> --to <id> --amount-cents <n> --authorized-by <userId> --reason-file <motivo.txt> [--commit]
```

- **Ejecutores sin `--commit`:** son ensayos que escriben y revierten. Solo admiten un SQLite existente del
  directorio temporal y se niegan contra una URL remota (exit 2). Contra producción se usa **solo** `--commit`.
- **`--out`:** nunca sobrescribe; guardá cada auditoría con un nombre nuevo.
- **Auditorías con token de solo lectura;** los ejecutores con `--commit`, con token de escritura.

**Códigos de salida de los ejecutores:**

| Código | Significado |
|---|---|
| 0 | OK |
| 1 | Abortado o rechazado antes del COMMIT: no se escribió nada |
| 2 | Uso inválido o destino no permitido: no se conectó |
| 3 | **Resultado incierto** (falló el COMMIT): no reintentar; ver más abajo |

## Orden de la ventana de producción

| Paso | Qué | Resultado esperado | Si no |
|---|---|---|---|
| 0 | Backup completo y verificado. Confirmar con la compañía qué cuota acreditó (**confirmado: noviembre**). Escribir el motivo en un archivo de texto, sin nombres. | Backup OK | No empezar |
| 1 | **Pausa de escrituras**: nadie carga cobros, lotes, rendiciones ni cuotas hasta el paso 10. | — | — |
| 2 | `audit-0041 --out 0041-pre.json` | exit 0, `phase: "pre"` | **Frenar** |
| 3 | `run-0041 --commit` | exit 0, `committed`, 5 objetos, `changedKeys: []`, `correctionsAfter: 0` | Ver «Cuándo frenar» |
| 4 | `audit-0041 --previous 0041-pre.json --out 0041-post.json` | exit 0, `phase: "post"`, `coincide_con_aplicada` | **Frenar** |
| 5 | `audit-reimputacion … --out reimp-pre.json` | exit 0, `phase: "pendiente"`, `alerts: []` | **Frenar** |
| 6 | Ensayo de la corrección sobre una **copia restaurada del backup** en el temporal, con la 0041 aplicada a esa copia: `run-reimputacion …` **sin** `--commit` | exit 0, `rolled_back`, `to.statusAfter: "pagada"`, `from.statusAfter: "vencida"` o `"pendiente"` | **Frenar** |
| 7 | `run-reimputacion … --commit` contra producción | exit 0, `committed`, `correctionId` asignado, mismos estados que el ensayo | Ver «Cuándo frenar» |
| 8 | `audit-reimputacion … --previous reimp-pre.json --out reimp-post.json` | exit 0, `phase: "aplicada"`, `coincide_con_aplicada` | **Frenar** |
| 9 | Verificación en la aplicación, solo lectura: la cuota destino figura pagada; la de origen, vencida y ofrecida para cobrar; la rendición y su detalle iguales; Caja igual. | Como lo esperado | **Frenar** |
| 10 | Levantar la pausa. | — | — |

## Cuándo frenar

- Cualquier exit distinto de 0, o un resultado distinto del esperado: no seguir y no reintentar a ciegas.
  Exit 1 = no se escribió nada; revisar las `failures` del ejecutor.
- **Exit 3 (resultado incierto):** mantener la pausa y **no reintentar**. Correr el auditor que corresponde con
  `--previous` de la auditoría inmediatamente anterior:

  | Veredicto | Qué significa |
  |---|---|
  | `no_aplicada` | No se aplicó; se puede decidir reintentar, manualmente |
  | `coincide_con_aplicada` | Quedó aplicado; seguir con el paso siguiente |
  | `coincide_con_revertida` | Solo esperable al auditar una vuelta: quedó revertido |
  | `compatible_sin_confirmar` / `discrepancia` | Revisar antes de cualquier otra acción |

## Vuelta atrás

- **0041:** la tabla y sus triggers pueden quedar; no afectan a la aplicación. No se borran.
- **Corrección:** se revierte con la misma herramienta en sentido inverso (`--from` la cuota destino y `--to`
  la de origen), con motivo propio. Pasa los mismos resguardos y queda registrada como otro evento. El evento
  original nunca se edita ni se borra.
- **Probado de punta a punta** (prueba R12 de `payment-reimputation.test.ts`, SQLite descartable con la API
  real). Ida y vuelta por la línea de comandos, con ensayo de la vuelta incluido:
  - el pago vuelve a la cuota de origen, sin cambiar ninguna otra columna;
  - quedan **dos** eventos en orden (ida y vuelta), cada uno con su motivo y su autorizante;
  - Caja (`/cash/summary`), la rendición (ítems, asignaciones y listado) y el lote quedan idénticos a los de
    antes de la ida;
  - la auditoría vuelve a `phase: "pendiente"` y el veredicto contra la auditoría anterior es
    `coincide_con_revertida`;
  - una nueva ida después de la vuelta también funciona (tercer evento).
- **Lo que la vuelta NO restaura:** el estado manual que tenía la cuota destino antes de la ida. Si estaba
  «pagada» sin respaldo (como noviembre en este caso), después de la vuelta queda **vencida** (o pendiente,
  según su vencimiento), porque el recálculo estándar no tiene en qué apoyar «pagada». Si hiciera falta
  volver a ese estado, es una decisión aparte, y no se hace con esta herramienta.
- **Auditoría de una vuelta:** usar siempre los ids de la corrección **original** (`--from` 9381, `--to` 9380
  en este caso) y `--previous` con la auditoría inmediatamente anterior. Esperado: `phase: "pendiente"`,
  `coincide_con_revertida`.
