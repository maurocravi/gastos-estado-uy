import { createClient } from '@supabase/supabase-js';
import { config } from './config.js';

// ---------------------------------------------------------------------------
// Reintentos ante fallas transitorias de red/gateway.
//
// Un solo 522 de Cloudflare (no pudo conectar con el servidor de Supabase)
// tiraba el job entero (run #126, 2026-11-21, en el upsert de releases).
//
// - Pedidos repetibles sin efecto extra (lecturas, upserts con
//   merge-duplicates, deletes, RPC de refresh): se reintentan ante cualquier
//   5xx de gateway o error de red.
// - Inserts simples (awards, award_items): solo si la conexión nunca llegó al
//   servidor (521/522/523). Si el insert pudo haberse aplicado, reintentarlo
//   duplicaría items, así que en ese caso falla como antes.
// El 500 es un error real de PostgREST (constraint, timeout de statement…) y
// no se reintenta.
// ---------------------------------------------------------------------------

const SIN_CONEXION = new Set([521, 522, 523]);
const GATEWAY = new Set([502, 503, 504, 520, 521, 522, 523, 524]);
const ESPERAS_MS = [2_000, 5_000, 15_000, 30_000];

function esRepetible(init: RequestInit | undefined): boolean {
  const metodo = (init?.method ?? 'GET').toUpperCase();
  if (metodo === 'GET' || metodo === 'HEAD' || metodo === 'DELETE') return true;
  const prefer = new Headers(init?.headers).get('Prefer') ?? '';
  return prefer.includes('resolution=merge-duplicates');
}

const fetchConReintentos: typeof fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  const repetible = esRepetible(init) || url.includes('/rest/v1/rpc/refresh_dash');
  for (let intento = 0; ; intento++) {
    let motivo: string;
    try {
      const res = await fetch(input, init);
      const reintentar = repetible ? GATEWAY.has(res.status) : SIN_CONEXION.has(res.status);
      if (!reintentar || intento >= ESPERAS_MS.length) return res;
      motivo = `HTTP ${res.status}`;
    } catch (err) {
      if (!repetible || intento >= ESPERAS_MS.length) throw err;
      motivo = (err as Error).message;
    }
    const espera = ESPERAS_MS[intento];
    const ruta = new URL(url).pathname;
    console.warn(`  ↻ ${init?.method ?? 'GET'} ${ruta}: ${motivo}; reintento en ${espera / 1000} s`);
    await new Promise((r) => setTimeout(r, espera));
  }
};

export const supabase = createClient(config.supabaseUrl, config.supabaseServiceKey, {
  auth: { persistSession: false },
  global: { fetch: fetchConReintentos },
});

// ---------------------------------------------------------------------------
// Tipos de fila (espejo del esquema en Postgres)
// ---------------------------------------------------------------------------

export interface EntityRow {
  id: string;
  name: string;
  legal_name: string | null;
  is_buyer: boolean;
  is_supplier: boolean;
}

export interface PurchaseRow {
  ocid: string;
  id_compra: number | null;
  buyer_id: string | null;
  tender_title: string | null;
  tender_description: string | null;
  status: string | null;
  last_updated: string | null;
}

export interface AwardRow {
  id: string; // uuid generado en el cliente para poder linkear los items
  ocid: string;
  award_id: string;
  supplier_id: string | null;
  status: string | null;
  award_date: string | null;
  notice_url: string | null;
}

export interface AwardItemRow {
  award_id: string; // uuid -> awards.id
  description: string | null;
  classification_id: string | null;
  classification_desc: string | null;
  quantity: number | null;
  unit_name: string | null;
  amount: number | null;
  currency: string | null;
  // amount_uyu / amount_usd quedan null: se completan en el paso de normalización
}

export interface ReleaseRow {
  release_id: string;
  ocid: string | null;
  tag: string | null;
  release_date: string | null;
  raw: unknown;
}

// ---------------------------------------------------------------------------
// Helpers de escritura por lote
// ---------------------------------------------------------------------------

function chunk<T>(rows: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

export async function upsertRows<T extends object>(
  table: string,
  rows: T[],
  onConflict: string,
): Promise<void> {
  for (const part of chunk(rows, config.dbChunkSize)) {
    const { error } = await supabase.from(table).upsert(part, { onConflict });
    if (error) throw new Error(`upsert ${table}: ${error.message}`);
  }
}

/** Compras ya guardadas para esos ocids, por ocid (para el merge cross-corrida). */
export async function selectPurchases(ocids: string[]): Promise<Map<string, PurchaseRow>> {
  const out = new Map<string, PurchaseRow>();
  // Lotes por debajo del tope de 1000 filas por request de PostgREST: como
  // ocid es PK, cada lote devuelve como mucho una fila por ocid pedido.
  for (const part of chunk(ocids, config.dbChunkSize)) {
    const { data, error } = await supabase
      .from('purchases')
      .select('ocid, id_compra, buyer_id, tender_title, tender_description, status, last_updated')
      .in('ocid', part);
    if (error) throw new Error(`leer purchases: ${error.message}`);
    for (const row of (data ?? []) as PurchaseRow[]) out.set(row.ocid, row);
  }
  return out;
}

export async function insertRows<T extends object>(table: string, rows: T[]): Promise<void> {
  for (const part of chunk(rows, config.dbChunkSize)) {
    const { error } = await supabase.from(table).insert(part);
    if (error) throw new Error(`insert ${table}: ${error.message}`);
  }
}

/** Borra las adjudicaciones (y por cascade sus items) de un conjunto de ocids. */
export async function deleteAwardsForOcids(ocids: string[]): Promise<void> {
  for (const part of chunk(ocids, config.dbChunkSize)) {
    const { error } = await supabase.from('awards').delete().in('ocid', part);
    if (error) throw new Error(`delete awards: ${error.message}`);
  }
}
