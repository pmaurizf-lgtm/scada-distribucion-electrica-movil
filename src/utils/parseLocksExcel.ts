/**
 * Excel LOTO / candados (p. ej. «Prueba 1 candados.xlsx»).
 *
 * Columnas clave:
 *  - D INTERRUPTOR (p. ej. CCM-6PWS0009-06, MSB-…-Q2B01-A)
 *  - E INTERRUPTOR NOMBRE CORTO
 *  - F EQUIPO SIT.CANDADO (CCM / panel)
 *  - G LOCAL
 *  - L Nº CANDADO
 *  - N COMENTARIO → polo CCM (41Q1) y/o refs embebidas (CCM-6PWSxxxx-NN, LCS-…, …)
 *    que a veces no aparecen en D/F.
 */
import * as XLSX from 'xlsx'
import type { Circuit, DistributionData, Equipment } from '../types'
import { incomingFeeds } from './cascadeModel'
import { looksLikeEquipmentId } from '../startupFeeds/parseDestinationsExcel'
import { findEquipmentByQuery } from './upstream'
import system690Json from '../data/system690.json'
import lockListJson from '../data/lockList.json'
import { RESPETO_ROWS } from './spareCircuits'

const MAX_LOCK_SHEET_CELLS = 200_000
const MAX_LOCK_TOKENS = 2_500
const MAX_LOCK_TARGETS = 3_000

/**
 * Alias polo de planta (41Q1) → circuitRef (CCM-6PWS0009-06).
 * Rev.D renombra protecciones a Qnn; el Excel LOTO sigue usando el polo real en N.
 */
function buildCcmPoloAliasMap(): Map<string, string> {
  const map = new Map<string, string>()
  const add = (originId: string, prot: string, circuitRef: string) => {
    const o = originId.trim().toUpperCase()
    const p = prot.split('_')[0]!.trim().toUpperCase()
    const ref = circuitRef.trim()
    if (!o || !p || !ref) return
    if (!/^CCM-/i.test(o) && !/^CCM-/i.test(ref)) return
    map.set(`${o}|${p}`, ref)
  }

  const rawCircuits =
    (system690Json as { circuits?: Array<Record<string, unknown>> }).circuits ??
    []
  for (const c of rawCircuits) {
    if (c.virtual) continue
    const originId = String(c.originId ?? '')
    const circuitRef = String(c.circuitRef ?? '')
    const protectionName = String(c.protectionName ?? '')
    if (originId && circuitRef && protectionName) {
      add(originId, protectionName, circuitRef)
    }
  }

  const locks =
    (lockListJson as { locks?: Record<string, CircuitLockInfo> }).locks ?? {}
  for (const info of Object.values(locks)) {
    if (!info?.interruptor || !/^CCM-/i.test(info.interruptor)) continue
    const ccm = info.interruptor.match(/^(CCM-[A-Z0-9]+)/i)?.[1]
    if (!ccm) continue
    for (const token of extractCircuitTokensFromComment(info.comment)) {
      if (/^\d{1,3}Q\d{1,2}/i.test(token)) {
        add(ccm, token, info.interruptor)
      }
    }
  }

  for (const row of RESPETO_ROWS) {
    if (!/^CCM-/i.test(row.originId)) continue
    add(row.originId, row.protectionName, row.circuitRef)
  }
  return map
}

let ccmPoloAliasCache: Map<string, string> | null = null
function ccmPoloAliasMap(): Map<string, string> {
  if (!ccmPoloAliasCache) ccmPoloAliasCache = buildCcmPoloAliasMap()
  return ccmPoloAliasCache
}

export type CircuitLockInfo = {
  lockNumber: string
  interruptor: string
  shortName?: string
  siteEquipment?: string
  local?: string
  /** Texto col. N (polo CCM u otros comentarios). */
  comment?: string
}

export type LockExcelEntry = {
  interruptor: string
  shortName?: string
  siteEquipment?: string
  local?: string
  lockNumber: string
  comment?: string
}

function cellStr(v: unknown): string | null {
  if (v == null || v === '') return null
  const s = String(v).trim()
  return s || null
}

/** Quita sufijos de polo Excel (-A/-B/-C/-D) y restos tras `_`. */
function normalizeInterruptorRef(raw: string): string[] {
  const base = raw.trim()
  const out = new Set<string>([base])
  const noPole = base.replace(/-[A-D]$/i, '')
  if (noPole !== base) out.add(noPole)
  const beforeUs = base.split('_')[0]!.trim()
  if (beforeUs && beforeUs !== base) {
    out.add(beforeUs)
    out.add(beforeUs.replace(/-[A-D]$/i, ''))
  }
  return [...out]
}

function normalizeProtLabel(raw: string | null | undefined): string | null {
  if (!raw) return null
  const s = raw.split('_')[0]!.trim()
  return s || null
}

/**
 * Tokens de interruptor / polo embebidos en el comentario (col. N).
 * Ej.: «Abrir CCM-6PWS0009-06», «41Q1_CANDADO CERRADO», «LCS-4PWS0004-2Q01».
 */
export function extractCircuitTokensFromComment(
  comment: string | null | undefined,
): string[] {
  if (!comment?.trim()) return []
  // `_` es «word char»: cortar sufijos LOTO antes de buscar límites.
  const text = comment
    .trim()
    .replace(/_CANDADO\b[\s\S]*$/gi, '')
    .replace(/_CANDADO.*/gi, '')
  const found = new Set<string>()

  // Prefijos de equipo/circuito habituales (PUMA / circuitRef), hasta `_` o fin.
  const refRe =
    /\b((?:CCM|MSB|LCS|SSB|ABT|PNL|TRF|JBX|SBT|SCV|UPS|FIU|RLP|GEN|SDG)-[A-Z0-9]+(?:-[A-Z0-9]+)*)(?=$|[^A-Z0-9-])/gi
  for (const m of text.matchAll(refRe)) {
    for (const v of normalizeInterruptorRef(m[1]!)) found.add(v)
  }

  // Polos tipo 41Q1 / 8Q1 (CCM), también pegados a `_CANDADO…` ya recortado.
  const poloRe = /\b(\d{1,3}Q\d{1,2}[A-Z]?)(?=$|[^A-Z0-9])/gi
  for (const m of text.matchAll(poloRe)) {
    const polo = normalizeProtLabel(m[1]!)
    if (polo) found.add(polo)
  }

  if (found.size === 0) {
    for (const v of normalizeInterruptorRef(text.trim())) {
      if (v.length >= 4) found.add(v)
    }
  }

  return [...found]
}

function isBoardOnlyRef(raw: string): boolean {
  // CCM-6PWS0009 / MSB-6PWS0001 sin sufijo de salida (-06, -Q1A01…)
  return /^(CCM|MSB|LCS|SSB|PNL|ABT)-[A-Z0-9]+$/i.test(raw.trim())
}

/** CCM de contexto (F o prefijo de D) para cruzar polos de N. */
function ccmContextFromEntry(entry: LockExcelEntry): string | null {
  if (entry.siteEquipment && /^CCM-/i.test(entry.siteEquipment)) {
    return entry.siteEquipment.trim()
  }
  if (/^CCM-/i.test(entry.interruptor)) {
    const m = entry.interruptor.match(/^(CCM-[A-Z0-9]+)/i)
    return m?.[1] ?? entry.interruptor.replace(/-\d+$/i, '')
  }
  return null
}

/**
 * Parsea filas del formato LOTO (cabecera con INTERRUPTOR / Nº CANDADO).
 * Si no reconoce cabeceras, devuelve [].
 */
export function parseLockEntriesFromWorkbook(
  data: ArrayBuffer,
): LockExcelEntry[] {
  const wb = XLSX.read(data, { type: 'array' })
  const sheetName = wb.SheetNames[0]
  if (!sheetName) return []
  const sheet = wb.Sheets[sheetName]
  const rows = XLSX.utils.sheet_to_json<(string | number | null)[]>(sheet, {
    header: 1,
    defval: null,
    raw: false,
  }) as (string | number | null)[][]

  if (rows.length > MAX_LOCK_SHEET_CELLS) return []
  if (rows.length < 2) return []

  const header = (rows[0] ?? []).map((c) =>
    String(c ?? '')
      .trim()
      .toUpperCase(),
  )
  const colD = header.findIndex((h) => h.includes('INTERRUPTOR') && !h.includes('CORTO'))
  const colE = header.findIndex((h) => h.includes('NOMBRE CORTO'))
  const colF = header.findIndex((h) => h.includes('EQUIPO SIT') || h.includes('SIT.CANDADO'))
  const colG = header.findIndex((h) => h.includes('LOCAL'))
  const colL = header.findIndex((h) => h.includes('CANDADO') && h.includes('N'))
  const colN = header.findIndex((h) => h === 'COMENTARIO' || h.includes('COMENTARIO'))

  // Fallback posiciones fijas del Excel de prueba (0-based): D=3, E=4, F=5, G=6, L=11, N=13
  const iD = colD >= 0 ? colD : 3
  const iE = colE >= 0 ? colE : 4
  const iF = colF >= 0 ? colF : 5
  const iG = colG >= 0 ? colG : 6
  const iL = colL >= 0 ? colL : 11
  const iN = colN >= 0 ? colN : 13

  const firstInterruptor = cellStr(rows[1]?.[iD])
  if (!firstInterruptor || !/^[A-Z0-9]/i.test(firstInterruptor)) {
    return []
  }

  const out: LockExcelEntry[] = []
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r]
    if (!row) continue
    const lockNumber = cellStr(row[iL])
    if (!lockNumber) continue
    const interruptor = cellStr(row[iD])
    const comment = cellStr(row[iN]) ?? undefined
    // D vacío pero N con ref/polo (típico CCM): igual aceptamos la fila.
    if (!interruptor && !comment) continue
    out.push({
      interruptor: interruptor || comment || '',
      shortName: cellStr(row[iE]) ?? undefined,
      siteEquipment: cellStr(row[iF]) ?? undefined,
      local: cellStr(row[iG]) ?? undefined,
      lockNumber,
      comment,
    })
    if (out.length >= MAX_LOCK_TARGETS) break
  }
  return out
}

/** Extrae tokens candidatas (IDs) de la 1ª hoja — compat. listas planas. */
export function parseLockTargetsFromWorkbook(data: ArrayBuffer): string[] {
  const structured = parseLockEntriesFromWorkbook(data)
  if (structured.length > 0) {
    return structured.map((e) => e.interruptor)
  }

  const wb = XLSX.read(data, { type: 'array' })
  const sheetName = wb.SheetNames[0]
  if (!sheetName) return []
  const sheet = wb.Sheets[sheetName]
  const rows = XLSX.utils.sheet_to_json<(string | number | null)[]>(sheet, {
    header: 1,
    defval: null,
    raw: false,
  }) as (string | number | null)[][]

  if (rows.length > MAX_LOCK_SHEET_CELLS) return []

  const seen = new Set<string>()
  const out: string[] = []

  for (const row of rows) {
    if (!row) continue
    for (const cell of row) {
      if (cell == null) continue
      const text = String(cell).trim()
      if (!text) continue
      if (
        !looksLikeEquipmentId(text) &&
        !/^[A-Z0-9][-A-Z0-9._]{3,}$/i.test(text)
      ) {
        continue
      }
      const key = text.toUpperCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(text)
      if (out.length >= MAX_LOCK_TOKENS) return out
    }
  }
  return out
}

function findCircuitByRefOrProt(
  circuits: Circuit[],
  candidates: string[],
): Circuit | undefined {
  for (const q of candidates) {
    const ql = q.toLowerCase()
    const hit = circuits.find(
      (c) =>
        !c.virtual &&
        (c.id.toLowerCase() === ql ||
          (c.circuitRef && c.circuitRef.toLowerCase() === ql) ||
          c.protectionName.toLowerCase() === ql),
    )
    if (hit) return hit
  }
  return undefined
}

function lockMetaFor(
  entry: LockExcelEntry,
  interruptorLabel: string,
): CircuitLockInfo {
  return {
    lockNumber: entry.lockNumber,
    interruptor: interruptorLabel,
    shortName: entry.shortName,
    siteEquipment: entry.siteEquipment,
    local: entry.local,
    comment: entry.comment,
  }
}

/**
 * Resuelve filas LOTO → circuitId + meta (nº candado).
 * CCM: cruza D (CCM-…-NN) con N (41Q1) / F (CCM-…).
 * Además: tokens embebidos en N (CCM-6PWSxxxx-NN, polos, LCS-…) → más candados.
 */
export function resolveLockEntries(
  data: DistributionData,
  entries: LockExcelEntry[],
  equipmentPool?: Equipment[],
): { locks: Record<string, CircuitLockInfo>; unresolved: string[] } {
  const circuits = data.circuits.filter((c) => !c.virtual)
  const pool =
    equipmentPool ??
    data.equipment.filter(
      (e) =>
        !e.virtual &&
        !e.id.startsWith('BUS-') &&
        !e.id.startsWith('SPARE-') &&
        e.id !== 'ORIGEN-PENDIENTE',
    )

  const locks: Record<string, CircuitLockInfo> = {}
  const unresolved: string[] = []

  const findByOriginAndProt = (originId: string, prot: string) => {
    const direct = circuits.find(
      (c) =>
        c.originId.toUpperCase() === originId.toUpperCase() &&
        c.protectionName.toLowerCase() === prot.toLowerCase(),
    )
    if (direct) return direct
    // Rev.D: protectionName es Qnn; el Excel trae 41Q1 en N → alias a circuitRef
    const aliased = ccmPoloAliasMap().get(
      `${originId.trim().toUpperCase()}|${prot.split('_')[0]!.trim().toUpperCase()}`,
    )
    if (!aliased) return undefined
    return findCircuitByRefOrProt(circuits, normalizeInterruptorRef(aliased))
  }

  for (const entry of entries) {
    const matched = new Map<string, Circuit>()

    const addCircuit = (c: Circuit | undefined) => {
      if (c) matched.set(c.id, c)
    }

    // D con ref completa (CCM-6PWS0009-06, MSB-…-Q1A01) — no el cuadro solo.
    if (!isBoardOnlyRef(entry.interruptor)) {
      addCircuit(
        findCircuitByRefOrProt(
          circuits,
          normalizeInterruptorRef(entry.interruptor),
        ),
      )
    }

    const ccmId = ccmContextFromEntry(entry)
    const commentTokens = extractCircuitTokensFromComment(entry.comment)

    // CCM: D/F dan el cuadro; N (o tokens) el polo 41Q1 / ref CCM-…-NN
    if (ccmId) {
      const protTokens = [
        normalizeProtLabel(entry.comment),
        ...commentTokens.filter((t) => /^\d{1,3}Q\d{1,2}/i.test(t)),
      ].filter(Boolean) as string[]

      for (const prot of [...new Set(protTokens)]) {
        addCircuit(findByOriginAndProt(ccmId, prot))
      }
      if (entry.shortName) {
        const suf = entry.shortName.replace(/^0+/, '') || entry.shortName
        addCircuit(
          circuits.find(
            (c) =>
              c.originId.toUpperCase() === ccmId.toUpperCase() &&
              (c.circuitRef || '').toUpperCase() ===
                `${ccmId}-${entry.shortName}`.toUpperCase(),
          ),
        )
        addCircuit(
          circuits.find(
            (c) =>
              c.originId.toUpperCase() === ccmId.toUpperCase() &&
              (c.circuitRef || '').toUpperCase().endsWith(`-${suf}`),
          ),
        )
      }
    }

    // Comentario: refs embebidas (CCM-6PWS0009-06, LCS-…-2Q01…)
    for (const token of commentTokens) {
      if (/^\d{1,3}Q\d{1,2}/i.test(token)) {
        // Polo suelto: solo dentro del CCM de la fila (evita falsos positivos).
        if (ccmId) addCircuit(findByOriginAndProt(ccmId, token))
        continue
      }
      if (isBoardOnlyRef(token)) continue
      addCircuit(
        findCircuitByRefOrProt(circuits, normalizeInterruptorRef(token)),
      )
    }

    // Equipo concreto (no cuadro CCM/MSB solo): acometida entrante.
    if (matched.size === 0 && !isBoardOnlyRef(entry.interruptor)) {
      const eq = findEquipmentByQuery(pool, entry.interruptor)
      if (eq && !isBoardOnlyRef(eq.id)) {
        const incoming = incomingFeeds(data, eq.id)
        addCircuit(incoming[0])
      }
    }

    if (matched.size === 0) {
      unresolved.push(
        entry.comment?.trim()
          ? `${entry.interruptor} (N: ${entry.comment.trim()})`
          : entry.interruptor,
      )
      continue
    }

    for (const circuit of matched.values()) {
      const label =
        circuit.circuitRef || circuit.protectionName || entry.interruptor
      locks[circuit.id] = lockMetaFor(entry, label)
    }
  }

  return { locks, unresolved }
}

/**
 * Resuelve cada token a circuitIds a candar (listas planas / compat).
 */
export function resolveLockCircuitIds(
  data: DistributionData,
  targets: string[],
  equipmentPool?: Equipment[],
): { circuitIds: string[]; unresolved: string[] } {
  const normalizedTargets =
    targets.length > MAX_LOCK_TARGETS ? targets.slice(0, MAX_LOCK_TARGETS) : targets

  const entries: LockExcelEntry[] = normalizedTargets.map((t) => ({
    interruptor: t,
    lockNumber: '—',
  }))
  const { locks, unresolved } = resolveLockEntries(
    data,
    entries,
    equipmentPool,
  )
  return { circuitIds: Object.keys(locks), unresolved }
}

/** Aplica meta de candados y abre protecciones. */
export function applyLocksToProtectionStatus(
  base: Record<string, 'abierta' | 'cerrada'>,
  circuitIds: string[],
): Record<string, 'abierta' | 'cerrada'> {
  const next = { ...base }
  for (const id of circuitIds) next[id] = 'abierta'
  return next
}

/**
 * Reengancha candados a la topología activa (Rev.C / Rev.D / Excel).
 * Los IDs de circuito cambian entre revisiones; la meta estable es `interruptor`
 * (y shortName / siteEquipment / comment) de CircuitLockInfo.
 */
export function remapLocksToTopology(
  data: DistributionData,
  lockInfoByCircuit: Record<string, CircuitLockInfo>,
  equipmentPool?: Equipment[],
): {
  lockedCircuits: string[]
  lockInfoByCircuit: Record<string, CircuitLockInfo>
  unresolved: string[]
} {
  const seen = new Set<string>()
  const entries: LockExcelEntry[] = []
  for (const info of Object.values(lockInfoByCircuit)) {
    if (!info?.interruptor) continue
    const key = `${info.lockNumber}|${info.interruptor}|${info.comment ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    entries.push({
      interruptor: info.interruptor,
      shortName: info.shortName,
      siteEquipment: info.siteEquipment,
      local: info.local,
      lockNumber: info.lockNumber,
      comment: info.comment,
    })
  }
  if (entries.length === 0) {
    return { lockedCircuits: [], lockInfoByCircuit: {}, unresolved: [] }
  }
  const { locks, unresolved } = resolveLockEntries(
    data,
    entries,
    equipmentPool,
  )
  return {
    lockedCircuits: Object.keys(locks),
    lockInfoByCircuit: locks,
    unresolved,
  }
}
