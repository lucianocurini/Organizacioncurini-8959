import { sqliteTable, text, integer, real } from "drizzle-orm/sqlite-core";

export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  password: text("password").notNull(), // hashed
  role: text("role").notNull().default("user"), // admin | user
  active: integer("active").notNull().default(1), // 1 = activo, 0 = suspendido
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
});

export const companies = sqliteTable("companies", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  cuit: text("cuit"),
  phone: text("phone"),
  email: text("email"),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
});

export const insureds = sqliteTable("insureds", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  dni: text("dni"),
  phone: text("phone"),
  email: text("email"),
  address: text("address"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
});

export const policies = sqliteTable("policies", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  policyNumber: text("policy_number").notNull(),
  type: text("type").notNull(), // automotor | hogar | accidentes | comercial
  status: text("status").notNull().default("activa"), // activa | vencida | cancelada | por_vencer
  companyId: integer("company_id").notNull().references(() => companies.id),
  insuredId: integer("insured_id").notNull().references(() => insureds.id),
  premium: real("premium"), // prima / monto base
  sumInsured: real("sum_insured"), // suma asegurada
  coverageType: text("coverage_type"), // tipo de cobertura
  monthlyFee: real("monthly_fee"), // cuota mensual
  deductible: real("deductible"), // franquicia
  billingCycle: text("billing_cycle"), // refacturación: mensual | trimestral | cuatrimestral | semestral
  installments: integer("installments"), // cantidad de cuotas
  vigencyPeriod: text("vigency_period"), // anual | semestral | cuatrimestral | mensual
  paymentMethod: text("payment_method"), // manual | cbu | tarjeta_credito
  startDate: text("start_date").notNull(),
  endDate: text("end_date").notNull(),
  nextRebillingDate: text("next_rebilling_date"), // próxima refacturación estimada — manual, independiente de start/end
  notes: text("notes"),
  // Automotor specific
  vehicleBrand: text("vehicle_brand"),
  vehicleModel: text("vehicle_model"),
  vehicleYear: integer("vehicle_year"),
  vehiclePlate: text("vehicle_plate"),
  isFleet: integer("is_fleet").notNull().default(0), // 0=individual, 1=flota
  // Hogar specific
  propertyAddress: text("property_address"),
  // Motovehiculo specific
  motoBrand: text("moto_brand"),
  motoModel: text("moto_model"),
  motoYear: integer("moto_year"),
  motoPlate: text("moto_plate"),
  motoEngine: text("moto_engine"),
  // Comercial specific
  businessName: text("business_name"),
  businessActivity: text("business_activity"),
  isRebilling: integer("is_rebilling").notNull().default(0), // 0=póliza original, 1=refacturación importada
  renewedFromId: integer("renewed_from_id"), // id de la póliza anterior que renueva
  parentPolicyId: integer("parent_policy_id"), // id de la póliza principal (ej: auto para accidentes_pasajeros)
  createdBy: integer("created_by").references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  // Anulación manual (POST /api/policies/:id/cancel) — migración 0020.
  // status="cancelada" sigue siendo el estado operativo (mismo valor que ya
  // escriben los importadores); estos campos son auditoría adicional, nunca
  // cambian el significado de status ni de endDate.
  // cancellationEffectiveDate: desde cuándo la póliza deja de tener cobertura
  // real (puede no coincidir ni con endDate ni con la fecha en que se carga).
  // cancelledAt: cuándo se REGISTRÓ la anulación en el sistema (siempre "ahora"
  // al momento del POST, nunca editable por el usuario).
  // cancellationSource: 'manual' | 'importador' | null.
  //   'manual'     — cargada por un usuario vía el endpoint dedicado.
  //   'importador' — reservado para cuando los importadores lo completen
  //                  (deuda futura, no en esta vuelta — ver los 7 call-sites
  //                  de anulación en index.ts, que hoy no tocan este campo).
  //   null         — anulaciones históricas sin este campo, o cualquier
  //                  anulación fuera de los dos flujos anteriores.
  cancelledAt: integer("cancelled_at", { mode: "timestamp" }),
  cancellationEffectiveDate: text("cancellation_effective_date"),
  cancellationReason: text("cancellation_reason"),
  cancellationNotes: text("cancellation_notes"),
  cancelledBy: integer("cancelled_by").references(() => users.id),
  cancellationSource: text("cancellation_source"),
  // Migración 0034 ("Pago de contado por período de facturación") — importe
  // OPCIONAL, en centavos, que la compañía ofrece para cancelar TODAS las
  // cuotas del período de EMISIÓN/RENOVACIÓN (rebillingId IS NULL en
  // policy_installments) por menos que su suma nominal. NULL = sin oferta
  // cargada, todo sigue funcionando exactamente igual que hoy. Editable
  // libremente hasta que exista actividad real sobre alguna cuota del
  // período (pago/imputación/rendición) — ver
  // src/lib/payments/cash-period-payments.ts. El registro INMUTABLE de un
  // cobro contado real vive en cash_period_payments (más abajo), nunca acá.
  cashPaymentAmountCents: integer("cash_payment_amount_cents"),
});

export const payments = sqliteTable("payments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  policyId: integer("policy_id").references(() => policies.id), // nullable — imputación manual sin póliza
  manualPayer: text("manual_payer"),
  manualPolicyNumber: text("manual_policy_number"),
  manualCompany: text("manual_company"),
  amount: real("amount").notNull(),
  paymentMethod: text("payment_method").notNull(), // efectivo | transferencia | cheque | link_pago
  paymentDate: text("payment_date").notNull(),
  periodMonth: text("period_month"), // e.g. "2024-03" — mes al que corresponde
  notes: text("notes"),
  status: text("status").notNull().default("confirmado"), // confirmado | pendiente | anulado
  rendered: integer("rendered").notNull().default(0), // 0 = en cartera, 1 = rendido
  renderedAt: integer("rendered_at", { mode: "timestamp" }),
  installmentId: integer("installment_id").references(() => policyInstallments.id),
  dueDate: text("due_date"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  // Etapa 4A: NULL para todo payment standalone (histórico o nuevo — sin
  // cambio de significado). Con valor: este payment es un HIJO de un cobro
  // múltiple (payment_batches) — sigue representando exactamente una cuota
  // (installmentId/policyId/amount sin cambios de semántica), pero sus
  // medios reales NO viven acá — ver comentario de paymentSplits más abajo.
  batchId: integer("batch_id").references(() => paymentBatches.id),
  // Migración 0037 (contado por período en un lote mixto): con valor, este
  // payment es una cuota cancelada por ese contado (cash_period_payments) —
  // guarda el nominal de su cuota, pero nunca se lista, rinde ni prorratea
  // suelto: el contado es UNA partida por su importe de contado. NULL para
  // todo otro payment, incluidos los hijos comunes de un lote mixto. Es la
  // única forma de separar, dentro de un mismo lote, las cuotas del contado
  // de las cuotas comunes (antes de 0037 un lote con contado era 100%
  // contado y alcanzaba con batchId; el backfill de 0037 vinculó esos).
  cashPeriodPaymentId: integer("cash_period_payment_id").references(() => cashPeriodPayments.id),
});

// Etapa 3A: desglose por medio de pago de un mismo payment. Todo payment
// STANDALONE (batchId IS NULL), incluso de un solo medio, tiene siempre al
// menos una fila acá (ver migración 0019 y
// src/lib/migrations/apply-0019-payment-splits.ts).
// payments.amount/paymentMethod NO cambian de significado — siguen siendo el
// total y el método resumen; esta tabla es información aditiva.
// CHECK amount_cents > 0 y el índice por payment_id se declaran en la
// migración 0019 (este proyecto no usa los helpers index()/check() de
// Drizzle — ver 0015_caja_propia.sql y 0017_installments_rebilling_id.sql).
//
// Etapa 4A — EXCEPCIÓN EXPLÍCITA a "todo payment tiene ≥1 split": un payment
// HIJO de un batch (payments.batchId NOT NULL) NO tiene ninguna fila acá.
// Sus medios reales viven una sola vez en payment_batch_splits del batch
// padre (nunca repartidos artificialmente entre las cuotas que cubre) — ver
// paymentBatches/paymentBatchSplits más abajo y src/lib/payments/batches.ts.
// El invariante "≥1 split" sigue vigente sin excepción para todo payment con
// batchId IS NULL.
export const paymentSplits = sqliteTable("payment_splits", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  paymentId: integer("payment_id").notNull().references(() => payments.id),
  method: text("method").notNull(), // mismo vocabulario libre que payments.paymentMethod
  amountCents: integer("amount_cents").notNull(),
  notes: text("notes"),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
});

// Etapa 4A: encabezado de un cobro que imputa varias cuotas del mismo
// asegurado (ej. un cheque/resumen que paga varias cuotas juntas). payments
// sigue representando una cuota individual (ver payments.batchId arriba) —
// este es el "recibo" real que las agrupa.
//
// baseAmountCents      = SUM(payments.amount) de sus hijos.
// surchargeAmountCents = recargos Pronto Pago aplicables ($800 por cuota
//                        Rivadavia elegible — nunca por recibo ni por
//                        póliza — ver src/lib/payments/batches.ts).
// totalReceivedCents   = baseAmountCents + surchargeAmountCents, y debe
//                        coincidir exactamente con SUM(paymentBatchSplits).
// CHECKs (base>0, surcharge>=0, total>0, status enum) e índices se declaran
// en la migración 0021 (mismo estilo SQL crudo que el resto del proyecto).
export const paymentBatches = sqliteTable("payment_batches", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // Nullable desde la migración 0026 (Etapa "lote multi-asegurado") — un
  // batch ya no representa necesariamente a un único asegurado (puede
  // mezclar pólizas de distintos integrantes de una familia, o ser 100%
  // manual_payment sin ninguna fila real detrás). Es un dato DERIVADO server
  // side (ver resolveBatchInsuredId en src/lib/payments/batches.ts), nunca
  // una restricción de creación: se guarda el insuredId real solo si TODOS
  // los ítems del batch coinciden en el mismo asegurado real; NULL si hay
  // más de uno, o si ninguno tiene un insuredId real.
  insuredId: integer("insured_id").references(() => insureds.id),
  baseAmountCents: integer("base_amount_cents").notNull(),
  surchargeAmountCents: integer("surcharge_amount_cents").notNull().default(0),
  totalReceivedCents: integer("total_received_cents").notNull(),
  paymentDate: text("payment_date").notNull(),
  status: text("status").notNull().default("confirmado"), // confirmado | anulado
  notes: text("notes"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  // Migración 0027 — trazabilidad de la anulación (POST
  // /payment-batches/:id/cancel). Los 3 quedan NULL mientras status sigue
  // "confirmado"; se completan juntos, una sola vez, en la misma transacción
  // que pone status="anulado" — nunca se editan por separado.
  cancelledAt: integer("cancelled_at", { mode: "timestamp" }),
  cancelledBy: integer("cancelled_by").references(() => users.id),
  cancellationReason: text("cancellation_reason"),
  // Migración 0030 (sobrantes/faltantes, Fase 2A): dinero REAL recibido (debe
  // coincidir con SUM(paymentBatchSplits.amountCents) del batch) —
  // totalReceivedCents arriba NO cambia de significado, sigue siendo lo
  // APLICADO/imputado a cuotas (baseAmountCents + surchargeAmountCents).
  // Backfill histórico: receivedAmountCents = totalReceivedCents, porque
  // hasta esta migración ambos eran siempre iguales por invariante. Ver
  // src/lib/payments/insured-account.ts para los helpers que usan la
  // diferencia entre ambos.
  receivedAmountCents: integer("received_amount_cents"),
  // Migración 0036 (titular de cuenta explícito): elegido por quien cobra,
  // independiente de insuredId de arriba (que sigue siendo un dato DERIVADO
  // de los ítems del batch, sin cambios). Un lote puede mezclar pólizas de
  // varios asegurados reales y aun así tener un único titular de cuenta
  // explícito — a diferencia de insuredId, que queda NULL en ese caso. NULL
  // para todo batch que no use el flujo de cuenta corriente con titular
  // (Etapa 1B-2/1B-3, todavía sin implementar).
  accountHolderInsuredId: integer("account_holder_insured_id").references(() => insureds.id),
});

// Etapa 4A: medios reales de un payment_batches — una sola vez por medio,
// nunca repartidos entre las cuotas que el batch cubre (ver comentario de
// paymentSplits más arriba). method NUNCA es "lote" ni "combinado" (esos son
// valores de resumen del payment padre/hijo, no medios reales) — mismo
// vocabulario real que ya usa payment_splits.method. CHECK de método/importe
// e índices se declaran en la migración 0022.
export const paymentBatchSplits = sqliteTable("payment_batch_splits", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  batchId: integer("batch_id").notNull().references(() => paymentBatches.id),
  method: text("method").notNull(),
  amountCents: integer("amount_cents").notNull(),
  notes: text("notes"),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
});

// Etapa 4B: cheques físicos concretos que componen un payment_batch_splits
// con method='cheque'. Un split cheque puede estar compuesto por uno o varios
// received_checks — nunca al revés, y un cheque NUNCA apunta directamente a
// un payment hijo ni a una cuota (esa relación es siempre indirecta, a
// través del batch_split -> batch -> payments hijos). SUM(amountCents) de los
// received_checks de un batchSplitId debe ser exactamente el amountCents de
// ese payment_batch_splits (ver migración 0023 y
// src/lib/payments/received-checks.ts).
//
// status: en_cartera -> entregado_compania -> cobrado | rechazado
// (terminales); anulado solo alcanzable desde en_cartera. Deliberadamente sin
// estado "depositado" en esta etapa. Transiciones válidas se validan en
// src/lib/payments/received-checks.ts (validateCheckStatusTransition), no acá
// — el CHECK de la migración 0023 solo restringe el vocabulario posible.
//
// Migración 0028: batchSplitId pasa a nullable y se agrega paymentSplitId —
// un cheque de un pago INDIVIDUAL (payment_splits con method='cheque') cuelga
// de paymentSplitId en vez de batchSplitId. Exactamente uno de los dos debe
// estar presente (CHECK XOR a nivel DB, ver migración 0028) — nunca ambos,
// nunca ninguno. Este archivo no encodea ese CHECK (ver comentario de
// paymentSplits más arriba sobre por qué este proyecto no usa el helper
// check() de Drizzle) — la única fuente de verdad es el SQL de la migración.
export const receivedChecks = sqliteTable("received_checks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  batchSplitId: integer("batch_split_id").references(() => paymentBatchSplits.id),
  paymentSplitId: integer("payment_split_id").references(() => paymentSplits.id),
  checkNumber: text("check_number").notNull(),
  bankName: text("bank_name").notNull(),
  bankCode: text("bank_code"),
  drawerName: text("drawer_name"),
  drawerDocument: text("drawer_document"),
  issueDate: text("issue_date"),
  dueDate: text("due_date").notNull(),
  amountCents: integer("amount_cents").notNull(),
  currency: text("currency").notNull().default("ARS"),
  status: text("status").notNull().default("en_cartera"),
  notes: text("notes"),
  receivedAt: integer("received_at", { mode: "timestamp" }).notNull(),
  deliveredAt: integer("delivered_at", { mode: "timestamp" }),
  clearedAt: integer("cleared_at", { mode: "timestamp" }),
  rejectedAt: integer("rejected_at", { mode: "timestamp" }),
  cancelledAt: integer("cancelled_at", { mode: "timestamp" }),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  // Migración 0038 — custodia física. NULL = recibido después de 0038 (en
  // cartera sin verificación); 'pendiente' = histórico que figuraba en
  // cartera, "A verificar" hasta confirmar que está; 'verificado' = confirmado.
  // Ver src/lib/payments/check-custody.ts.
  custodyVerification: text("custody_verification"),
  custodyVerifiedAt: integer("custody_verified_at", { mode: "timestamp" }),
  custodyVerifiedBy: integer("custody_verified_by").references(() => users.id),
  // Migración 0039 — un administrador marcó este cheque HISTÓRICO como fuera
  // de cartera (no se reconstruye su salida: status sigue 'en_cartera' y
  // custody_verification sigue 'pendiente'). Nunca se entrega en una rendición.
  outOfPortfolioAt: integer("out_of_portfolio_at", { mode: "timestamp" }),
  outOfPortfolioBy: integer("out_of_portfolio_by").references(() => users.id),
});

// Migración 0038 (Etapa 2, bloque 2) — entrega física de un cheque de cartera
// a una compañía al confirmar una rendición. Compañía, número y fecha quedan
// copiados; remittanceId pasa a null si la rendición se elimina.
// status: entregado -> devolucion_pendiente (rendición anulada, el cheque
// sigue fuera de cartera) -> devuelto (devolución física confirmada). Índice
// único parcial ux_check_deliveries_active_check: a lo sumo UNA entrega
// activa (entregado | devolucion_pendiente) por cheque.
export const checkDeliveries = sqliteTable("check_deliveries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  receivedCheckId: integer("received_check_id").notNull().references(() => receivedChecks.id),
  remittanceId: integer("remittance_id").references(() => remittances.id),
  remittanceNumber: integer("remittance_number").notNull(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  companyName: text("company_name").notNull(),
  deliveredOn: text("delivered_on").notNull(),
  amountCents: integer("amount_cents").notNull(),
  status: text("status").notNull().default("entregado"),
  remittanceCancelledAt: integer("remittance_cancelled_at", { mode: "timestamp" }),
  returnedAt: integer("returned_at", { mode: "timestamp" }),
  returnedBy: integer("returned_by").references(() => users.id),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

export const deliveries = sqliteTable("deliveries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  policyId: integer("policy_id").references(() => policies.id), // nullable — envío manual sin póliza
  // Migración 0031 — opcional; obligatorio A NIVEL APLICACIÓN cuando
  // documentType="refacturacion" y policyId no es null (ver
  // lib/deliveries/validation.ts). Siempre null en registros manuales.
  rebillingId: integer("rebilling_id").references(() => rebillings.id),
  manualRecipient: text("manual_recipient"),
  manualPolicyNumber: text("manual_policy_number"),
  manualCompany: text("manual_company"),
  documentType: text("document_type").notNull(), // poliza | refacturacion
  channel: text("channel").notNull(), // whatsapp | email | copia_cliente | retiro_oficina
  // pendiente | enviado | entregado (flujo vigente desde 0031) | realizado
  // (valor histórico — solo vía PATCH /deliveries/:id/complete legacy, nunca
  // se reinterpreta ni se reescribe en filas existentes).
  status: text("status").notNull().default("pendiente"),
  scheduledDate: text("scheduled_date"),
  // Migración 0031 — fecha en que el seguimiento pasó a "enviado". Distinta
  // de scheduledDate (programada) y de completedDate (entregado/realizado).
  sentDate: text("sent_date"),
  completedDate: text("completed_date"),
  notes: text("notes"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
});

export const claims = sqliteTable("claims", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  policyId: integer("policy_id").references(() => policies.id), // nullable — puede no tener póliza vinculada
  claimNumber: text("claim_number"),
  status: text("status").notNull().default("pendiente"), // pendiente | nuevo | en_curso | reclamo_tercero | resuelto
  // Datos manuales (cuando no hay póliza vinculada)
  manualInsured: text("manual_insured"),
  manualCompany: text("manual_company"),
  manualPolicyNumber: text("manual_policy_number"),
  manualPolicyType: text("manual_policy_type"),
  manualNotes: text("manual_notes"),
  // Paso 2
  incidentDate: text("incident_date"),
  incidentTime: text("incident_time"),
  incidentLocation: text("incident_location"),
  incidentDescription: text("incident_description"),
  damages: text("damages"),
  // Tercero
  thirdPartyName: text("third_party_name"),
  thirdPartyDni: text("third_party_dni"),
  thirdPartyPhone: text("third_party_phone"),
  thirdPartyVehiclePlate: text("third_party_vehicle_plate"),
  thirdPartyVehicleBrand: text("third_party_vehicle_brand"),
  thirdPartyVehicleModel: text("third_party_vehicle_model"),
  thirdPartyInsurer: text("third_party_insurer"),
  thirdPartyPolicyNumber: text("third_party_policy_number"),
  // Paso 3
  claimFiled: integer("claim_filed").default(0),
  claimFiledDate: text("claim_filed_date"),
  claimCompany: text("claim_company"),
  claimNumberThird: text("claim_number_third"),
  claimNotes: text("claim_notes"),
  // Paso 4
  resolved: integer("resolved").default(0),
  resolvedDate: text("resolved_date"),
  resolutionNotes: text("resolution_notes"),
  resolutionAmount: real("resolution_amount"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
});

// Personas aseguradas dentro de una póliza (accidentes / ART)
export const policyInsuredPersons = sqliteTable("policy_insured_persons", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  policyId: integer("policy_id").notNull().references(() => policies.id),
  name: text("name").notNull(),
  dni: text("dni"),
  birthDate: text("birth_date"),       // YYYY-MM-DD
  relationship: text("relationship"),  // titular | cónyuge | hijo | empleado | otro
  phone: text("phone"),
  email: text("email"),
  notes: text("notes"),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
});

export const policyFleetVehicles = sqliteTable("policy_fleet_vehicles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  policyId: integer("policy_id").notNull().references(() => policies.id),
  brand: text("brand"),
  model: text("model"),
  year: integer("year"),
  plate: text("plate"),           // patente
  chasis: text("chasis"),         // número de chasis
  engine: text("engine"),         // número de motor
  color: text("color"),
  sumInsured: real("sum_insured"), // suma asegurada individual
  notes: text("notes"),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
});

export const policyInstallments = sqliteTable("policy_installments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  policyId: integer("policy_id").notNull().references(() => policies.id),
  number: integer("number").notNull(),
  dueDate: text("due_date").notNull(),
  amount: real("amount").notNull(),
  status: text("status").notNull().default("pendiente"), // pendiente | pagada | vencida | no_exigible | duplicada
  // no_exigible: la póliza dueña fue anulada manualmente (ver policies.cancelledAt)
  // con effectiveDate <= dueDate — la cuota deja de ser cobrable, pero nunca se
  // borra ni se confunde con "pagada" (ver src/lib/policies/cancellation.ts).
  // duplicada (migración 0035): cuota sobrante generada por un error de
  // importación sobre un período que ya tenía su cuota canónica real — nunca
  // tuvo cobertura propia, distinto de no_exigible (que sí la tuvo y la
  // perdió). Nunca exigible/vencida/cobrable/rendible ni parte de la cantidad
  // real del plan — ver duplicateOfInstallmentId más abajo y
  // src/lib/policies/duplicate-invalidation.ts para el helper central que
  // todo consumidor debe reutilizar en vez de repetir el filtro a mano.
  notes: text("notes"),
  rendered: integer("rendered").notNull().default(0), // 1 = rendida a compañía sin cobrar al asegurado
  renderedAt: integer("rendered_at", { mode: "timestamp" }),
  // null = cuota base de la póliza; con valor = generada por esa refacturación puntual
  rebillingId: integer("rebilling_id").references(() => rebillings.id),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  // Migración 0035 — invalidación trazable. duplicateOfInstallmentId
  // (autorreferencial, sin .references() acá por el mismo criterio ya usado
  // en policies.renewedFromId/parentPolicyId — la FK real vive en el SQL de
  // la migración, no en el ORM) apunta a la fila CANÓNICA que se conserva
  // activa; NULL en toda fila que no sea duplicada. invalidatedAt/By/reason
  // solo se completan junto con status='duplicada', los tres a la vez,
  // nunca por separado — mismo criterio que policies.cancelledAt/
  // cancelledBy/cancellationReason (migración 0020).
  duplicateOfInstallmentId: integer("duplicate_of_installment_id"),
  invalidatedAt: integer("invalidated_at", { mode: "timestamp" }),
  invalidatedBy: integer("invalidated_by").references(() => users.id),
  invalidationReason: text("invalidation_reason"),
  // Migración 0040 — "Pagada (histórico)": pagada fuera de la oficina, marcada
  // por un administrador (POST /policies/:id/installments/historical-paid/mark).
  // Apunta al evento 'marcar' vigente de installmentHistoricalPaidEvents; NULL
  // = sin marca. La cuota queda en status 'pagada' (todos los filtros
  // existentes la tratan como pagada); la marca solo distingue el origen:
  // nunca hay un pago detrás. Ver src/lib/installments/historical-paid.ts.
  historicalPaidEventId: integer("historical_paid_event_id"),
});

// Migración 0040 — auditoría de SOLO ALTA (triggers en la base impiden editar
// o borrar) de las marcas "Pagada (histórico)". Un evento por cuota y acción;
// operationId agrupa el lote. Revertir agrega un evento 'revertir' que apunta
// al 'marcar' original (revertsEventId), que nunca se toca.
export const installmentHistoricalPaidEvents = sqliteTable("installment_historical_paid_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  operationId: text("operation_id").notNull(),
  installmentId: integer("installment_id").notNull().references(() => policyInstallments.id),
  policyId: integer("policy_id").notNull().references(() => policies.id),
  action: text("action").notNull(), // marcar | revertir
  previousStatus: text("previous_status").notNull(),
  newStatus: text("new_status").notNull(),
  reason: text("reason").notNull(),
  revertsEventId: integer("reverts_event_id"),
  createdBy: integer("created_by").notNull().references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

// Migración 0041 — registro de SOLO ALTA (triggers en la base impiden editar o
// borrar) de las correcciones de imputación de pagos hechas con
// src/lib/corrections/run-reimputacion-pago.ts: quién autorizó, cuándo, el
// motivo, el pago y las cuotas de origen y destino. Se inserta en la MISMA
// transacción que mueve el pago; un trigger exige que el pago ya apunte a la
// cuota destino. La aplicación no escribe en esta tabla.
export const paymentImputationCorrections = sqliteTable("payment_imputation_corrections", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  paymentId: integer("payment_id").notNull().references(() => payments.id),
  paymentBatchId: integer("payment_batch_id").references(() => paymentBatches.id),
  policyId: integer("policy_id").notNull().references(() => policies.id),
  fromInstallmentId: integer("from_installment_id").notNull().references(() => policyInstallments.id),
  toInstallmentId: integer("to_installment_id").notNull().references(() => policyInstallments.id),
  amountCents: integer("amount_cents").notNull(),
  fromStatusBefore: text("from_status_before").notNull(),
  fromStatusAfter: text("from_status_after").notNull(),
  toStatusBefore: text("to_status_before").notNull(),
  toStatusAfter: text("to_status_after").notNull(),
  reason: text("reason").notNull(),
  authorizedBy: integer("authorized_by").notNull().references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

export const rebillings = sqliteTable("rebillings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  policyId: integer("policy_id").notNull().references(() => policies.id),
  billingStart: text("billing_start").notNull(),
  billingEnd: text("billing_end").notNull(),
  premium: real("premium"),
  monthlyFee: real("monthly_fee"),
  sumInsured: real("sum_insured"),
  notes: text("notes"),
  // Migración 0025 — datos del grupo de cuotas que esta refacturación genera
  // en policy_installments (rebillingId = este id). NULL en refacturaciones
  // históricas que nunca generaron cuotas (el bug original); se completan
  // recién al editar esa refacturación (ver PUT /rebillings/:id, caso A).
  installmentCount: integer("installment_count"), // cantidad de cuotas de ESTA refacturación puntual
  firstDueDate: text("first_due_date"), // vencimiento de la primera cuota del grupo — valor propio, no derivado de billingStart
  deductible: real("deductible"), // franquicia vigente al momento de esta refacturación (histórico por período)
  createdBy: integer("created_by").references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  // Migración 0034 — mismo campo y mismo criterio que policies.cashPaymentAmountCents
  // más arriba, pero para el período de ESTA refacturación puntual
  // (policy_installments.rebillingId = este id).
  cashPaymentAmountCents: integer("cash_payment_amount_cents"),
  // Migración 0035 — invalidación trazable, mismo criterio y mismos 5 campos
  // que policy_installments más arriba (duplicateOfRebillingId sin
  // .references() acá por la misma razón: autorreferencia, FK real en el SQL
  // de la migración). status default 'activa' es el valor histórico
  // implícito de TODA fila existente antes de esta migración — nunca hubo
  // otro estado. Una refacturación 'duplicada' nunca debe sumarse,
  // proyectarse ni mostrarse como período activo — ver
  // src/lib/policies/duplicate-invalidation.ts.
  status: text("status").notNull().default("activa"), // activa | duplicada
  duplicateOfRebillingId: integer("duplicate_of_rebilling_id"),
  invalidatedAt: integer("invalidated_at", { mode: "timestamp" }),
  invalidatedBy: integer("invalidated_by").references(() => users.id),
  invalidationReason: text("invalidation_reason"),
});

export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
});

// ─── TASKS ────────────────────────────────────────────────────────────────────
// Templates: tareas fijas mensuales
export const taskTemplates = sqliteTable("task_templates", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  description: text("description"),
  dayOfMonth: integer("day_of_month"), // 1-28 o null = sin fecha fija
  order: integer("order").notNull().default(0),
  active: integer("active").notNull().default(1),
  isAdminOnly: integer("is_admin_only").notNull().default(0), // 1 = solo visible para admin
  createdBy: integer("created_by").references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
});

// Tasks: instancias (fijas o únicas)
//
// dismissed (migración 0032) — descarte explícito del usuario, DISTINTO de
// status. Una tarea recurrente (isRecurring=1) borrada por el usuario NUNCA
// se elimina físicamente: se marca dismissed=1 para que GET /tasks deje de
// devolverla Y para que el auto-generador (index.ts) la reconozca como "ya
// existe para este template/mes" y no la vuelva a crear. Borrar una
// instancia recurrente además desactiva su task_template y propaga
// dismissed=1 a toda instancia del mismo template con monthYear >= al mes
// borrado (corta la recurrencia desde ese mes en adelante, no solo omite
// el mes actual — ver DELETE /tasks/:id en index.ts). Las instancias con
// monthYear anterior quedan con dismissed=0 como historial. Las tareas
// únicas (templateId null) no usan este campo — su DELETE sigue siendo
// físico.
// Índice único (template_id, month_year) declarado en migración 0033, no
// acá — este proyecto no declara índices/constraints en Drizzle (ver
// comentario de paymentSplits más arriba).
export const tasks = sqliteTable("tasks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  templateId: integer("template_id").references(() => taskTemplates.id), // null = tarea única
  monthYear: text("month_year").notNull(), // "2026-05" format
  title: text("title").notNull(),
  description: text("description"),
  dueDate: text("due_date"), // fecha específica YYYY-MM-DD opcional
  status: text("status").notNull().default("pendiente"), // pendiente | realizada
  isRecurring: integer("is_recurring").notNull().default(0), // 1 = generada desde template
  isAdminOnly: integer("is_admin_only").notNull().default(0), // 1 = solo visible para admin
  dismissed: integer("dismissed").notNull().default(0), // 1 = descartada por el usuario (solo recurrentes)
  createdBy: integer("created_by").references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  completedAt: integer("completed_at", { mode: "timestamp" }),
});

// ─── IMPORT LOGS ──────────────────────────────────────────────────────────────
export const importLogs = sqliteTable("import_logs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  source: text("source").notNull(), // "gmail" | "manual"
  filename: text("filename"),
  gmailMessageId: text("gmail_message_id").unique(),
  fechaArchivo: text("fecha_archivo"), // YYYY-MM-DD del archivo importado
  importedAt: integer("imported_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  status: text("status").notNull().default("ok"), // "ok" | "error" | "partial"
  registrosImportados: integer("registros_importados").notNull().default(0),
  rebillings: integer("rebillings").notNull().default(0),
  endosos: integer("endosos").notNull().default(0),
  anulaciones: integer("anulaciones").notNull().default(0),
  duplicados: integer("duplicados").notNull().default(0),
  revisar: integer("revisar").notNull().default(0),
  skipped: integer("skipped").notNull().default(0),
  errors: text("errors"), // JSON array of strings
  createdBy: integer("created_by").references(() => users.id),
});

// ─── CAJA ─────────────────────────────────────────────────────────────────────
// Cobros manuales (no vienen de Cobranzas/payments)
export const cashEntries = sqliteTable("cash_entries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  clientName: text("client_name").notNull(),
  policyNumber: text("policy_number"),
  companyName: text("company_name"),
  amount: real("amount").notNull(),
  paymentMethod: text("payment_method").notNull(), // efectivo | transferencia | cheque
  paymentDate: text("payment_date").notNull(),    // YYYY-MM-DD
  dueDate: text("due_date"),
  notes: text("notes"),
  rendered: integer("rendered").notNull().default(0),
  renderedAt: integer("rendered_at", { mode: "timestamp" }),
  entryType: text("entry_type").notNull().default("normal"), // normal | pronto_pago_surcharge
  paymentId: integer("payment_id").references(() => payments.id), // único por payment cuando entry_type = 'pronto_pago_surcharge' (ver ux_cash_entries_pronto_pago_payment)
  createdBy: integer("created_by").references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  // Migración 0027 — mismo criterio sin CHECK a nivel DB que cashExpenses.status
  // (texto libre). 'activo' es el único valor real hasta esta etapa;
  // 'anulado' se usa exclusivamente para el recargo Pronto Pago de un
  // payment_batches cancelado (POST /payment-batches/:id/cancel) — nunca se
  // borra la fila, solo se marca. No confundir con `rendered`: un recargo
  // puede estar anulado y rendered=0 a la vez (nunca llegó a rendirse).
  status: text("status").notNull().default("activo"), // activo | anulado
  voidedAt: integer("voided_at", { mode: "timestamp" }),
});

// Adeudados por asegurados
export const cashDebts = sqliteTable("cash_debts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  clientName: text("client_name").notNull(),
  policyNumber: text("policy_number"),
  companyName: text("company_name"),
  amount: real("amount").notNull(),
  dueDate: text("due_date"),
  notes: text("notes"),
  status: text("status").notNull().default("pendiente"), // pendiente | cobrado
  createdBy: integer("created_by").references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
});

// ─── RENDICIONES ──────────────────────────────────────────────────────────────
export const remittances = sqliteTable("remittances", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  date: text("date").notNull(),
  canal: text("canal").notNull(),
  notes: text("notes"),
  paymentBreakdown: text("payment_breakdown").notNull().default("{}"),
  prontoPagoSurcharge: real("pronto_pago_surcharge").default(0),
  totalAmount: real("total_amount").notNull().default(0),
  totalPaid: real("total_paid").notNull().default(0),
  status: text("status").notNull().default("confirmada"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
});

export const remittanceItems = sqliteTable("remittance_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  remittanceId: integer("remittance_id").notNull().references(() => remittances.id),
  source: text("source").notNull(),
  sourceId: integer("source_id"),
  amount: real("amount").notNull(),
  debtorStatus: text("debtor_status").notNull().default("pagado"),
  paidAt: integer("paid_at", { mode: "timestamp" }),
  clientName: text("client_name"),
  policyNumber: text("policy_number"),
  companyName: text("company_name"),
  paymentMethod: text("payment_method"),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
});

// Etapa 4C: vínculo real entre una rendición y los instrumentos de pago
// concretos que la componen (ver migración 0024 para el detalle completo de
// cada caso). remittanceItemId es NULL para las allocations de un cobro
// múltiple (payment_batches) — ese batch se rinde completo, no hay un ítem
// individual al que atarla (ver src/lib/payments/remittance-allocations.ts).
// paymentId/paymentBatchId son denormalizados a propósito (auditoría directa
// sin join extra). Exactamente uno de paymentSplitId/paymentBatchSplitId/
// cashEntryId identifica el instrumento real "hoja" (CHECK en la migración);
// receivedCheckId es un disambiguador adicional dentro de un
// paymentBatchSplitId con method='cheque' (nunca aparece sin él).
export const remittanceAllocations = sqliteTable("remittance_allocations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  remittanceId: integer("remittance_id").notNull().references(() => remittances.id),
  remittanceItemId: integer("remittance_item_id").references(() => remittanceItems.id),
  paymentId: integer("payment_id").references(() => payments.id),
  paymentSplitId: integer("payment_split_id").references(() => paymentSplits.id),
  paymentBatchId: integer("payment_batch_id").references(() => paymentBatches.id),
  paymentBatchSplitId: integer("payment_batch_split_id").references(() => paymentBatchSplits.id),
  receivedCheckId: integer("received_check_id").references(() => receivedChecks.id),
  cashEntryId: integer("cash_entry_id").references(() => cashEntries.id),
  method: text("method").notNull(), // mismo vocabulario que payment_splits.method
  amountCents: integer("amount_cents").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

// ─── CUENTA CORRIENTE DEL ASEGURADO (sobrantes/faltantes) ──────────────────
//
// Migración 0030, Fase 2A. Ledger CON SIGNO por asegurado real: positivo =
// saldo a favor (crédito), negativo = saldo deudor (débito). Saldo vigente =
// SUM(signedAmountCents) WHERE status='activo'. insuredId es siempre
// requerido (NOT NULL) — el caso sin asegurado real (batch 100%
// manual_payment) usa paymentAmountAdjustments más abajo, nunca esta tabla.
//
// reason es obligatorio A NIVEL APLICACIÓN (no hay CHECK de DB) para
// ajuste_manual/devolucion_saldo_favor/saldo_deudor; authorizedBy es
// obligatorio a nivel app únicamente para ajuste_manual — mismo criterio que
// el resto del proyecto de no encodear reglas de negocio condicionales en
// CHECKs de esquema. Ver src/lib/payments/insured-account.ts para los
// helpers puros que leen/escriben este ledger y calculan cómo cada tipo de
// movimiento afecta (o no) a Caja.
export const insuredAccountMovements = sqliteTable("insured_account_movements", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  insuredId: integer("insured_id").notNull().references(() => insureds.id),
  // saldo_a_favor | saldo_deudor | aplicacion_saldo_favor | cobro_saldo_deudor
  // | devolucion_saldo_favor | ajuste_manual — CHECK en la migración 0030.
  type: text("type").notNull(),
  signedAmountCents: integer("signed_amount_cents").notNull(),
  status: text("status").notNull().default("activo"), // activo | anulado
  originPaymentId: integer("origin_payment_id").references(() => payments.id),
  originBatchId: integer("origin_batch_id").references(() => paymentBatches.id),
  relatedPaymentId: integer("related_payment_id").references(() => payments.id),
  relatedInstallmentId: integer("related_installment_id").references(() => policyInstallments.id),
  reason: text("reason"),
  authorizedBy: integer("authorized_by").references(() => users.id),
  createdBy: integer("created_by").notNull().references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  settledAt: integer("settled_at", { mode: "timestamp" }),
  notes: text("notes"),
  // Migración 0036: fecha efectiva del movimiento (YYYY-MM-DD, validada en
  // aplicación, sin CHECK de formato a nivel DB — mismo criterio que el
  // resto de las columnas de fecha en TEXT de este esquema), separada de
  // createdAt (momento REAL de inserción, nunca backdateado). NULL en toda
  // fila histórica — se interpreta como "fecha efectiva = fecha de
  // createdAt", sin reescribir nada retroactivamente.
  effectiveDate: text("effective_date"),
});

// Ajuste manual PURO para el caso sin asegurado real (batch 100%
// manual_payment, insuredId null por diseño — ver comentario de paymentBatches
// arriba). amountCents con signo; exactamente uno de paymentId/paymentBatchId
// (CHECK XOR en la migración 0030). A diferencia de insuredAccountMovements,
// reason/authorizedBy son SIEMPRE obligatorios a nivel DB (NOT NULL) — todo
// registro acá es por definición un ajuste administrativo, sin excepción.
export const paymentAmountAdjustments = sqliteTable("payment_amount_adjustments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  paymentId: integer("payment_id").references(() => payments.id),
  paymentBatchId: integer("payment_batch_id").references(() => paymentBatches.id),
  amountCents: integer("amount_cents").notNull(),
  reason: text("reason").notNull(),
  authorizedBy: integer("authorized_by").notNull().references(() => users.id),
  createdBy: integer("created_by").notNull().references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  // Migración 0036: mismo criterio que insuredAccountMovements.effectiveDate
  // de arriba — fecha efectiva separada de createdAt, NULL en todo lo
  // histórico.
  effectiveDate: text("effective_date"),
});

// ─── FINANCIACIÓN DE LOTES CON TITULAR DE CUENTA (Migración 0036) ─────────
//
// Etapa 1B-1 — solo esquema, ningún endpoint usa todavía estas dos tablas
// (eso es Etapa 1B-2/1B-3). Ver src/api/migrations/0036_account_holder_funding.sql
// para el diseño completo y la justificación de cada CHECK/índice.

// Reparto fuente↔destino de UN lote — con qué plata (real o virtual) se
// canceló cada destino nominal. No reemplaza payment_batch_splits/
// received_checks (instrumentos de cobranza reales) ni remittance_allocations
// (instrumento con el que se rinde a la compañía) — es el eslabón nuevo
// entre "cuánto puso el cliente/su cuenta corriente" y "a qué cuota/recargo
// se lo aplicó".
export const paymentBatchFundingAllocations = sqliteTable("payment_batch_funding_allocations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  paymentBatchId: integer("payment_batch_id").notNull().references(() => paymentBatches.id),
  // Fuente — exactamente una de las tres (CHECK en la migración 0036).
  paymentBatchSplitId: integer("payment_batch_split_id").references(() => paymentBatchSplits.id),
  sourceAccountMovementId: integer("source_account_movement_id").references(() => insuredAccountMovements.id),
  paymentAmountAdjustmentId: integer("payment_amount_adjustment_id").references(() => paymentAmountAdjustments.id),
  // Destino — exactamente uno de los tres (CHECK en la migración 0036).
  paymentId: integer("payment_id").references(() => payments.id),
  cashEntryId: integer("cash_entry_id").references(() => cashEntries.id),
  destinationAccountMovementId: integer("destination_account_movement_id").references(() => insuredAccountMovements.id),
  amountCents: integer("amount_cents").notNull(),
  createdBy: integer("created_by").notNull().references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

// Idempotencia de la operación de financiación con titular de cuenta — sin
// precedente en el proyecto. Diseño "sin placeholder": la fila se inserta
// una sola vez, al final de la transacción que crea el batch, cuando ya se
// conocen todos sus valores (por eso los 4 campos son NOT NULL desde el
// esquema, sin estado intermedio incompleto).
export const accountHolderFundingIdempotencyKeys = sqliteTable("account_holder_funding_idempotency_keys", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  createdBy: integer("created_by").notNull().references(() => users.id),
  endpoint: text("endpoint").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  requestFingerprint: text("request_fingerprint").notNull(),
  paymentBatchId: integer("payment_batch_id").notNull().references(() => paymentBatches.id),
  responseStatus: integer("response_status").notNull(),
  responseSnapshot: text("response_snapshot").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

// ─── GASTOS DE CAJA ──────────────────────────────────────────────────────────
export const cashExpenses = sqliteTable("cash_expenses", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  date: text("date").notNull(),
  description: text("description").notNull(),
  amount: real("amount").notNull(),
  category: text("category"),
  notes: text("notes"),
  type: text("type").notNull().default("gasto_operativo"), // gasto_operativo | sueldo
  paymentMethod: text("payment_method").notNull().default("efectivo"),
  payeeName: text("payee_name"),
  salaryPeriod: text("salary_period"),
  status: text("status").notNull().default("registrado"), // registrado | conciliado | anulado
  reconciledAt: integer("reconciled_at", { mode: "timestamp" }),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
});

// ─── COMISIONES ───────────────────────────────────────────────────────────────
export const commissionEntries = sqliteTable("commission_entries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  companyId: integer("company_id").references(() => companies.id),
  date: text("date").notNull(),
  amount: real("amount").notNull(),
  notes: text("notes"),
  paymentMethod: text("payment_method").notNull().default("transferencia"),
  periodMonth: text("period_month"),
  status: text("status").notNull().default("registrado"), // registrado | anulado
  createdBy: integer("created_by").references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
});

// ─── IVA ──────────────────────────────────────────────────────────────────────
export const ivaEntries = sqliteTable("iva_entries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  companyId: integer("company_id").references(() => companies.id),
  date: text("date").notNull(),
  amount: real("amount").notNull(),
  notes: text("notes"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
});

// ─── CAJA PROPIA ──────────────────────────────────────────────────────────────
// CHECK en DB: type IN ('aporte','reintegro'), amount > 0,
//              payment_method IN ('efectivo','transferencia'), status IN ('registrado','anulado')
export const ownMoneyMovements = sqliteTable("own_money_movements", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  type: text("type").notNull(), // aporte | reintegro
  date: text("date").notNull(),
  amount: real("amount").notNull(), // > 0
  paymentMethod: text("payment_method").notNull().default("efectivo"), // efectivo | transferencia
  status: text("status").notNull().default("registrado"), // registrado | anulado
  notes: text("notes"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
});

// ─── PAGO DE CONTADO POR PERÍODO DE FACTURACIÓN ────────────────────────────
//
// Migración 0034. Registro de auditoría INMUTABLE de un cobro que canceló
// TODAS las cuotas de un período (policyId + rebillingId, mismo criterio de
// "período" que src/web/lib/rebilling-groups.ts) por un importe menor a su
// suma nominal — la diferencia es un descuento comercial, nunca un
// faltante/sobrante/ajuste de redondeo (ver src/lib/payments/
// cash-period-payments.ts). 1:1 con paymentBatchId — la sola existencia de
// esta fila con status='confirmado' ES el discriminador "este payment_batches
// es un cobro de período de contado" (no se agrega ninguna columna a
// paymentBatches para esto).
//
// nominalAmountCents/cashAmountCents/discountAmountCents son un SNAPSHOT al
// momento del cobro — nunca dependen de policies.cashPaymentAmountCents/
// rebillings.cashPaymentAmountCents después de creado este registro (esos
// campos siguen siendo editables hasta el próximo cobro de OTRO período,
// pero ya no afectan a este).
//
// "Cuotas canceladas" no se duplica acá: son exactamente los payments con
// cashPeriodPaymentId = id (Migración 0037; cada uno con su installmentId
// real). Desde 0037 un lote puede ser MIXTO: el contado más cuotas comunes
// de otras pólizas — esas cuotas comunes también tienen batchId =
// paymentBatchId pero cashPeriodPaymentId NULL. Sigue habiendo como máximo
// un contado por lote (ux_cash_period_payments_batch_id).
//
// rendered/renderedAt: el período se rinde como UN SOLO instrumento (ver
// POST /remittances, item.source = "payment_batch") — a diferencia de un
// payment_batches común, donde cada hijo se rinde por separado (Migración
// 0029), así que este estado no puede vivir en payments.rendered de un
// hijo puntual.
export const cashPeriodPayments = sqliteTable("cash_period_payments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  paymentBatchId: integer("payment_batch_id").notNull().references(() => paymentBatches.id),
  policyId: integer("policy_id").notNull().references(() => policies.id),
  rebillingId: integer("rebilling_id").references(() => rebillings.id),
  nominalAmountCents: integer("nominal_amount_cents").notNull(),
  cashAmountCents: integer("cash_amount_cents").notNull(),
  discountAmountCents: integer("discount_amount_cents").notNull(),
  status: text("status").notNull().default("confirmado"), // confirmado | anulado
  rendered: integer("rendered").notNull().default(0),
  renderedAt: integer("rendered_at", { mode: "timestamp" }),
  cancelledAt: integer("cancelled_at", { mode: "timestamp" }),
  cancelledBy: integer("cancelled_by").references(() => users.id),
  createdBy: integer("created_by").notNull().references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});
