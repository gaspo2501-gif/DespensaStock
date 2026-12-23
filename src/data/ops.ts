/**
 * Escrituras de DespensaStock v2.
 *
 * Reglas de compatibilidad:
 * - Se escriben los mismos documentos, colecciones y campos que usaba la app anterior.
 * - Solo se agregan campos opcionales (unitCost, margin, minStockAlert, archived, expectedMp, countedMp,
 *   autoTransferId, closureId, paymentBreakdown en cobros combinados, creditApplied, lateClosure).
 * - Nunca se borra un documento: se anula (status: 'CANCELLED') o se archiva.
 * - Si Firestore rechaza una escritura con conexión, el error llega a la pantalla (no se muestra "guardado").
 */
import {
  collection, deleteField, doc, getDocs, increment, query, serverTimestamp, where,
} from 'firebase/firestore';
// Escrituras con marca de cambio (_u): ver fsx.ts.
import { isQuotaError, runTransaction, setDoc, updateDoc, writeBatch } from './fsx';
import { db } from '../services/firebase/config';
import { getArgentinaToday } from '../utils/dateUtils';
import { Customer, Fund, Loc, LOCS, Pay, Product, Purchase } from '../core/model';
import { money as fmt, payTotal, saleMethodFor } from '../core/calc';
import { isOnline, runWrite } from './sync';

const rnd = () => Math.random().toString(36).slice(2, 7);
const nowIso = () => new Date().toISOString();
const ts = serverTimestamp;

/** Stock en la sucursal leído de un documento crudo (mismas reglas de la app anterior). */
function rawStock(d: any): { aimogasta: number; olascoaga: number } {
  const legacy = Number(d?.stockQuantity ?? d?.stock ?? 0) || 0;
  const m = d?.stockByLocation && typeof d.stockByLocation === 'object' ? d.stockByLocation : {};
  return {
    aimogasta: typeof m.aimogasta === 'number' ? m.aimogasta : legacy,
    olascoaga: typeof m.olascoaga === 'number' ? m.olascoaga : 0,
  };
}
function fullStockUpdate(map: { aimogasta: number; olascoaga: number }) {
  const total = map.aimogasta + map.olascoaga;
  return { stockByLocation: { aimogasta: map.aimogasta, olascoaga: map.olascoaga }, stockQuantity: total, stock: total };
}
/**
 * Cambio de stock sin leer antes: si el producto ya tiene el mapa por sucursal, usa sumas atómicas
 * (no pisa lo que se vendió en la otra sucursal al mismo tiempo). Si es un producto viejo sin mapa,
 * escribe el mapa completo a partir de lo que se conoce.
 */
function deltaStockUpdate(p: Product, loc: Loc, delta: number): Record<string, any> {
  if (p.hasMap) {
    return { [`stockByLocation.${loc}`]: increment(delta), stockQuantity: increment(delta), stock: increment(delta) };
  }
  const map = { ...p.stock, [loc]: p.stock[loc] + delta };
  return fullStockUpdate(map);
}

/** Igual que deltaStockUpdate pero cambiando las dos sucursales a la vez. */
function deltaStockUpdate2(p: Product, delta: { aimogasta: number; olascoaga: number }): Record<string, any> {
  const tot = delta.aimogasta + delta.olascoaga;
  if (p.hasMap) {
    const r: Record<string, any> = { stockQuantity: increment(tot), stock: increment(tot) };
    if (delta.aimogasta) r['stockByLocation.aimogasta'] = increment(delta.aimogasta);
    if (delta.olascoaga) r['stockByLocation.olascoaga'] = increment(delta.olascoaga);
    return r;
  }
  return fullStockUpdate({ aimogasta: p.stock.aimogasta + delta.aimogasta, olascoaga: p.stock.olascoaga + delta.olascoaga });
}

export class UserError extends Error {}

/* ============================ VENTAS ============================ */
export interface SaleLine { product: Product; qty: number; unitPrice: number; savePrice?: boolean }

export async function createSale(args: { lines: SaleLine[]; pay: Pay; customer?: Customer; loc: Loc }) {
  const { lines, pay, customer, loc } = args;
  if (!lines.length) throw new UserError('El carrito está vacío.');
  const total = Math.round(lines.reduce((t, l) => t + l.qty * l.unitPrice, 0) * 100) / 100;
  if (Math.abs(payTotal(pay) - total) >= 1) throw new UserError('Las partes del pago tienen que sumar el total de la venta.');
  if (pay.credit > 0 && !customer) throw new UserError('Elegí el cliente a cuyo nombre queda el fiado.');
  if (lines.some((l) => !(l.unitPrice > 0))) throw new UserError('Hay productos sin precio.');

  const method = saleMethodFor(pay);
  const saleId = `sale_${Date.now()}_${rnd()}`;
  const iso = nowIso();
  const date = getArgentinaToday();
  const items = lines.map((l) => {
    const it: Record<string, any> = {
      productId: l.product.id, barcode: l.product.barcode, name: l.product.name, brand: l.product.brand || '',
      presentation: l.product.presentation || '', quantity: l.qty, unitPrice: l.unitPrice, subtotal: l.qty * l.unitPrice,
    };
    if (typeof l.product.cost === 'number') it.unitCost = l.product.cost; // costo al momento de la venta
    return it;
  });
  const sale: Record<string, any> = {
    id: saleId, date, createdAt: ts(), createdAtIso: iso, items, totalAmount: total,
    totalItemsCount: lines.reduce((t, l) => t + l.qty, 0), paymentMethod: method, locationId: loc,
  };
  if (method === 'mixed') sale.paymentBreakdown = { cash: pay.cash, mercado_pago: pay.mp, transfer: pay.transfer, credit: pay.credit };
  if (customer && pay.credit > 0) { sale.customerId = customer.id; sale.customerName = customer.name; }
  const debt = pay.credit > 0 && customer ? {
    id: `mov_debt_${Date.now()}_${rnd()}`, customerId: customer.id, type: 'DEBT', amount: pay.credit,
    description: method === 'credit' ? 'Venta fiada' : 'Venta fiada (pago combinado)', saleId, locationId: loc,
    createdAtIso: iso, createdAt: ts(),
  } : null;

  const saleRef = doc(db, 'sales', saleId);
  if (isOnline()) {
    try {
      await runTransaction(db, async (tx: any) => {
        const snaps: any[] = [];
        for (const l of lines) snaps.push(await tx.get(doc(db, 'products', l.product.id)));
        lines.forEach((l, i) => {
          const s = snaps[i];
          if (!s.exists()) throw new UserError(`“${l.product.name}” ya no existe en el catálogo.`);
          const st = rawStock(s.data());
          if (st[loc] < l.qty) throw new UserError(`No alcanza el stock de “${l.product.name}” en ${LOCS[loc]}: hay ${st[loc]}.`);
          const upd: Record<string, any> = { ...fullStockUpdate({ ...st, [loc]: st[loc] - l.qty }), updatedAt: ts() };
          if (l.savePrice) upd.salePrice = l.unitPrice;
          tx.update(s.ref, upd);
        });
        tx.set(saleRef, sale);
        if (debt) tx.set(doc(db, 'account_movements', debt.id), debt);
      });
      return { saleId, total, queued: false };
    } catch (e: any) {
      if (e instanceof UserError) throw e;
      const code = e?.code || '';
      if (code !== 'unavailable' && code !== 'deadline-exceeded' && !isQuotaError(e)) throw e;
      // Sin respuesta del servidor, o cupo diario de lecturas agotado: se guarda sin leer antes
      // (descuenta el stock con sumas atómicas), igual que una venta sin conexión.
    }
  }
  const b = writeBatch(db);
  for (const l of lines) {
    const upd: Record<string, any> = { ...deltaStockUpdate(l.product, loc, -l.qty), updatedAt: ts() };
    if (l.savePrice) upd.salePrice = l.unitPrice;
    b.update(doc(db, 'products', l.product.id), upd);
  }
  b.set(saleRef, { ...sale, savedOffline: true });
  if (debt) b.set(doc(db, 'account_movements', debt.id), debt);
  const r = await runWrite(() => b.commit());
  return { saleId, total, queued: r === 'queued' };
}

export async function cancelSale(saleId: string, reason: string) {
  if (!isOnline()) throw new UserError('Para anular una venta hace falta conexión.');
  if (!reason.trim()) throw new UserError('Escribí el motivo de la anulación.');
  const why = reason.trim(); const iso = nowIso();
  // Misma lógica que la app anterior: devuelve el stock, anula la deuda del fiado y los movimientos de caja de la venta.
  const [debtSnap, cashSnap] = await Promise.all([
    getDocs(query(collection(db, 'account_movements'), where('saleId', '==', saleId))),
    getDocs(query(collection(db, 'cash_movements'), where('sourceId', '==', saleId))),
  ]);
  const cancel = { status: 'CANCELLED', cancelledAt: ts(), cancelledAtIso: iso, cancellationReason: why };
  await runTransaction(db, async (tx: any) => {
    const saleRef = doc(db, 'sales', saleId);
    const sSnap = await tx.get(saleRef);
    if (!sSnap.exists()) throw new UserError('No se encontró la venta.');
    const sd = sSnap.data();
    if (sd.status === 'CANCELLED') throw new UserError('Esta venta ya estaba anulada.');
    const loc: Loc = sd.locationId === 'olascoaga' ? 'olascoaga' : 'aimogasta';
    const qtyBy = new Map<string, number>();
    for (const it of (sd.items || [])) if (it.productId) qtyBy.set(it.productId, (qtyBy.get(it.productId) || 0) + (Number(it.quantity) || 0));
    const prodSnaps: any[] = [];
    for (const pid of qtyBy.keys()) prodSnaps.push(await tx.get(doc(db, 'products', pid)));
    const debtSnaps: any[] = [];
    for (const d of debtSnap.docs) if (d.data().type === 'DEBT') debtSnaps.push(await tx.get(d.ref));
    const cashSnaps: any[] = [];
    for (const d of cashSnap.docs) cashSnaps.push(await tx.get(d.ref));
    if (sd.paymentMethod === 'credit' && !debtSnaps.length) throw new UserError('No se encontró la deuda de esta venta fiada.');
    for (const ps of prodSnaps) {
      if (!ps.exists()) continue;
      const st = rawStock(ps.data());
      tx.update(ps.ref, { ...fullStockUpdate({ ...st, [loc]: st[loc] + (qtyBy.get(ps.id) || 0) }), updatedAt: ts() });
    }
    for (const d of debtSnaps) if (d.exists() && d.data().status !== 'CANCELLED') tx.update(d.ref, cancel);
    for (const c of cashSnaps) if (c.exists() && c.data().status !== 'CANCELLED') tx.update(c.ref, cancel);
    tx.update(saleRef, cancel);
  });
  return true;
}

/**
 * Corrige la forma de pago de una venta ya registrada (por ejemplo, se cargó en efectivo y era Mercado Pago).
 * No toca el stock ni los productos. Las cajas se recalculan solas porque se derivan de la venta.
 * Si la venta tenía fiado, se anula esa deuda; si la nueva forma tiene fiado, se crea la deuda nueva.
 * Queda guardado el historial del cambio en la propia venta (paymentHistory).
 */
export async function changeSalePayment(args: { saleId: string; pay: Pay; customer?: Customer; reason?: string; customerBalance?: number }) {
  const { saleId, pay, customer, reason } = args;
  if (!isOnline()) throw new UserError('Para cambiar la forma de pago hace falta conexión.');
  if (pay.credit > 0 && !customer) throw new UserError('Elegí el cliente a cuyo nombre queda el fiado.');
  const [debtSnap, cashSnap] = await Promise.all([
    getDocs(query(collection(db, 'account_movements'), where('saleId', '==', saleId))),
    getDocs(query(collection(db, 'cash_movements'), where('sourceId', '==', saleId))),
  ]);
  const iso = nowIso();
  const why = (reason || '').trim() || 'Cambio de forma de pago';
  let summary = '';
  await runTransaction(db, async (tx: any) => {
    const ref = doc(db, 'sales', saleId);
    const s = await tx.get(ref);
    if (!s.exists()) throw new UserError('No se encontró la venta.');
    const d = s.data();
    if (d.status === 'CANCELLED') throw new UserError('La venta está anulada.');
    const total = Number(d.totalAmount) || 0;
    if (Math.abs(payTotal(pay) - total) >= 1) throw new UserError('Las partes del pago tienen que sumar el total de la venta.');
    const debts: any[] = [];
    for (const m of debtSnap.docs) { const x = await tx.get(m.ref); if (x.exists() && x.data().type === 'DEBT' && x.data().status !== 'CANCELLED') debts.push(x); }
    const cash: any[] = [];
    for (const m of cashSnap.docs) { const x = await tx.get(m.ref); if (x.exists() && x.data().sourceType === 'SALE' && x.data().status !== 'CANCELLED') cash.push(x); }
    const oldCredit = debts.reduce((t, x) => t + (Number(x.data().amount) || 0), 0);
    const oldCustomer = d.customerId || (debts[0] && debts[0].data().customerId);
    // Si se quita un fiado que el cliente ya había pagado, lo pagado queda como saldo a favor del cliente.
    const method = saleMethodFor(pay);
    const before = { paymentMethod: d.paymentMethod || 'cash', paymentBreakdown: d.paymentBreakdown || null, customerId: d.customerId || null };
    const after = { paymentMethod: method, paymentBreakdown: method === 'mixed' ? { cash: pay.cash, mercado_pago: pay.mp, transfer: pay.transfer, credit: pay.credit } : null, customerId: pay.credit > 0 && customer ? customer.id : null };
    const upd: Record<string, any> = {
      paymentMethod: method,
      paymentBreakdown: method === 'mixed' ? after.paymentBreakdown : deleteField(),
      paymentHistory: [...(Array.isArray(d.paymentHistory) ? d.paymentHistory : []), { changedAtIso: iso, reason: why, before, after }],
      updatedAt: ts(),
    };
    if (pay.credit > 0 && customer) { upd.customerId = customer.id; upd.customerName = customer.name; }
    else { upd.customerId = deleteField(); upd.customerName = deleteField(); }
    tx.update(ref, upd);
    const cancel = { status: 'CANCELLED', cancelledAt: ts(), cancelledAtIso: iso, cancellationReason: why };
    for (const x of debts) tx.update(x.ref, cancel);
    for (const x of cash) tx.update(x.ref, cancel); // registros de caja viejos de esta venta (la app nueva no los usa)
    if (pay.credit > 0 && customer) {
      const id = `mov_debt_${Date.now()}_${rnd()}`;
      tx.set(doc(db, 'account_movements', id), {
        id, customerId: customer.id, type: 'DEBT', amount: pay.credit, description: method === 'credit' ? 'Venta fiada' : 'Venta fiada (pago combinado)',
        saleId, locationId: d.locationId || 'aimogasta', createdAtIso: d.createdAtIso || iso, createdAt: d.createdAt || ts(), notes: 'Por cambio de forma de pago',
      });
    }
    summary = method;
  });
  return summary || 'ok';
}

/**
 * Pasa una venta a la otra sucursal (se cargó en la sucursal equivocada).
 * Devuelve el stock a la sucursal original y lo descuenta en la nueva; la deuda de fiado y las cajas
 * pasan a la sucursal nueva. Queda guardado el historial en la venta (locationHistory).
 */
export async function changeSaleLocation(saleId: string, to: Loc, reason?: string) {
  if (!isOnline()) throw new UserError('Para cambiar la sucursal de una venta hace falta conexión.');
  const [debtSnap, cashSnap] = await Promise.all([
    getDocs(query(collection(db, 'account_movements'), where('saleId', '==', saleId))),
    getDocs(query(collection(db, 'cash_movements'), where('sourceId', '==', saleId))),
  ]);
  const iso = nowIso();
  const why = (reason || '').trim() || 'Cambio de sucursal';
  const negatives: string[] = [];
  await runTransaction(db, async (tx: any) => {
    const ref = doc(db, 'sales', saleId);
    const s = await tx.get(ref);
    if (!s.exists()) throw new UserError('No se encontró la venta.');
    const d = s.data();
    if (d.status === 'CANCELLED') throw new UserError('La venta está anulada.');
    const from: Loc = d.locationId === 'olascoaga' ? 'olascoaga' : 'aimogasta';
    if (from === to) throw new UserError('La venta ya está en ' + LOCS[to] + '.');
    const byProd = new Map<string, { qty: number; name: string }>();
    for (const it of (Array.isArray(d.items) ? d.items : [])) {
      if (!it.productId) continue;
      const x = byProd.get(it.productId) || { qty: 0, name: it.name || 'Producto' };
      x.qty += Number(it.quantity) || 0; byProd.set(it.productId, x);
    }
    const keys = [...byProd.keys()];
    const prodSnaps: any[] = [];
    for (const k of keys) prodSnaps.push(await tx.get(doc(db, 'products', k)));
    const others: any[] = [];
    for (const m of [...debtSnap.docs, ...cashSnap.docs]) { const x = await tx.get(m.ref); if (x.exists()) others.push(x); }
    prodSnaps.forEach((ps, i) => {
      if (!ps.exists()) return;
      const x = byProd.get(keys[i])!;
      const st = rawStock(ps.data());
      const next = { ...st, [from]: st[from] + x.qty, [to]: st[to] - x.qty };
      if (next[to] < 0) negatives.push(x.name + ' (' + next[to] + ')');
      tx.update(ps.ref, { ...fullStockUpdate(next), updatedAt: ts() });
    });
    tx.update(ref, {
      locationId: to,
      locationHistory: [...(Array.isArray(d.locationHistory) ? d.locationHistory : []), { changedAtIso: iso, reason: why, from, to }],
      updatedAt: ts(),
    });
    for (const x of others) tx.update(x.ref, { locationId: to });
  });
  return { negatives };
}

/** Pasar un gasto o un cobro de fiado a la otra sucursal (no mueve stock). */
export async function changeRecordLocation(col: 'expenses' | 'account_movements', id: string, to: Loc) {
  if (!isOnline()) throw new UserError('Para cambiar la sucursal hace falta conexión.');
  await updateDoc(doc(db, col, id), { locationId: to, updatedAt: ts() });
  return true;
}

/* ============================ CLIENTES ============================ */
export async function createCustomer(name: string, phone: string): Promise<Customer> {
  const clean = name.trim();
  if (!clean) throw new UserError('Escribí el nombre del cliente.');
  const id = `cust_${Date.now()}_${rnd()}`;
  const iso = nowIso();
  await runWrite(() => setDoc(doc(db, 'customers', id), { id, name: clean, phone: phone.trim(), notes: '', createdAtIso: iso, updatedAtIso: iso, createdAt: ts(), updatedAt: ts() }));
  return { id, name: clean, phone: phone.trim(), notes: '' };
}

export async function registerCustomerPayment(args: { customerId: string; amount: number; cash: number; mp: number; balance: number; loc: Loc }) {
  const { customerId, amount, cash, mp, balance, loc } = args;
  if (!(amount > 0)) throw new UserError('Ingresá cuánto paga.');
  if (Math.abs(cash + mp - amount) >= 1) throw new UserError('Efectivo y Mercado Pago tienen que sumar lo que paga.');
  const id = `mov_pay_${Date.now()}_${rnd()}`;
  const method = cash > 0 && mp > 0 ? 'mixed' : mp > 0 ? 'mercado_pago' : 'cash';
  const extra = amount - Math.max(0, balance);
  const payload: Record<string, any> = {
    id, customerId, type: 'PAYMENT', amount, paymentMethod: method, locationId: loc,
    description: extra > 0.5 ? (balance > 0.5 ? 'Pago a cuenta (deja ' + fmt(extra) + ' a favor)' : 'Plata dejada a cuenta (a favor)') : 'Pago a cuenta',
    createdAtIso: nowIso(), createdAt: ts(),
  };
  if (method === 'mixed') payload.paymentBreakdown = { cash, mercado_pago: mp };
  return runWrite(() => setDoc(doc(db, 'account_movements', id), payload));
}

/* ============================ PRODUCTOS ============================ */
export interface ProductInput {
  name: string; barcode: string; category: string; brand?: string; presentation?: string; description?: string; imageUrl?: string;
  price?: number; min?: number; initialStock?: number; source?: string;
}
export async function saveNewProduct(input: ProductInput, loc: Loc, existing: Product[]): Promise<string> {
  const code = input.barcode.trim(), name = input.name.trim();
  if (!name) throw new UserError('Escribí el nombre del producto.');
  if (!code) throw new UserError('Escribí o escaneá el código de barras.');
  const dup = existing.find((p) => p.barcode === code);
  if (dup) throw new UserError(`Ese código ya es de “${dup.name}”.`);
  const id = `prod_${code}_${Date.now()}`;
  const st = Math.max(0, Math.round(input.initialStock || 0));
  const map = { aimogasta: loc === 'aimogasta' ? st : 0, olascoaga: loc === 'olascoaga' ? st : 0 };
  const data: Record<string, any> = {
    barcode: code, name, brand: (input.brand || '').trim(), category: input.category || 'Otros', presentation: (input.presentation || '').trim(),
    description: (input.description || '').trim(), imageUrl: (input.imageUrl || '').trim(), source: input.source || 'manual',
    createdAt: ts(), updatedAt: ts(), ...fullStockUpdate(map),
  };
  if (input.price && input.price > 0) data.salePrice = input.price;
  if (typeof input.min === 'number' && input.min >= 0) data.minStockAlert = Math.round(input.min);
  await runWrite(() => setDoc(doc(db, 'products', id), data));
  return id;
}
export async function updateProduct(p: Product, input: ProductInput, existing: Product[]) {
  const code = input.barcode.trim(), name = input.name.trim();
  if (!name) throw new UserError('Escribí el nombre del producto.');
  if (!code) throw new UserError('Escribí o escaneá el código de barras.');
  const dup = existing.find((x) => x.barcode === code && x.id !== p.id);
  if (dup) throw new UserError(`Ese código ya es de “${dup.name}”.`);
  const upd: Record<string, any> = { name, barcode: code, category: input.category || 'Otros', brand: (input.brand || '').trim(), presentation: (input.presentation || '').trim(), updatedAt: ts() };
  if (input.price && input.price > 0) upd.salePrice = input.price;
  if (typeof input.min === 'number' && input.min >= 0) upd.minStockAlert = Math.round(input.min);
  await runWrite(() => updateDoc(doc(db, 'products', p.id), upd));
}
export async function archiveProduct(p: Product) {
  if (p.stock.aimogasta !== 0 || p.stock.olascoaga !== 0) throw new UserError('Para archivar un producto su stock tiene que estar en 0 en las dos sucursales.');
  await runWrite(() => updateDoc(doc(db, 'products', p.id), { archived: true, updatedAt: ts() }));
  return true;
}
export async function adjustStock(p: Product, loc: Loc, op: 'add' | 'sub' | 'set', qty: number, reason: string) {
  if (!isOnline()) throw new UserError('Para ajustar stock a mano hace falta conexión.');
  if (!(qty >= 0)) throw new UserError('Ingresá la cantidad.');
  if (!reason) throw new UserError('Elegí el motivo del ajuste.');
  const ref = doc(db, 'products', p.id);
  let before = 0, after = 0;
  await runTransaction(db, async (tx: any) => {
    const s = await tx.get(ref);
    if (!s.exists()) throw new UserError('El producto ya no existe.');
    const st = rawStock(s.data());
    before = st[loc];
    after = op === 'add' ? before + qty : op === 'sub' ? before - qty : qty;
    if (after < 0) throw new UserError(`No se puede dejar el stock en negativo (hay ${before}).`);
    tx.update(ref, { ...fullStockUpdate({ ...st, [loc]: after }), updatedAt: ts() });
    const aid = `adj_${Date.now()}_${rnd()}`;
    tx.set(doc(db, 'stock_adjustments', aid), { id: aid, productId: p.id, productName: p.name, locationId: loc, before, after, reason, createdAtIso: nowIso(), createdAt: ts() });
  });
  return { before, after };
}
export async function transferStock(p: Product, from: Loc, qty: number) {
  if (!isOnline()) throw new UserError('Para pasar stock entre sucursales hace falta conexión.');
  if (!(qty > 0)) throw new UserError('Ingresá cuántas unidades pasás.');
  const to: Loc = from === 'aimogasta' ? 'olascoaga' : 'aimogasta';
  const ref = doc(db, 'products', p.id);
  await runTransaction(db, async (tx: any) => {
    const s = await tx.get(ref);
    const st = rawStock(s.data());
    if (st[from] < qty) throw new UserError(`En ${LOCS[from]} hay ${st[from]}.`);
    tx.update(ref, { ...fullStockUpdate({ ...st, [from]: st[from] - qty, [to]: st[to] + qty }), updatedAt: ts() });
    const id = `trans_${Date.now()}_${rnd()}`;
    tx.set(doc(db, 'stock_transfers', id), {
      id, date: getArgentinaToday(), productId: p.id, barcode: p.barcode, productName: p.name, quantity: qty,
      sourceLocationId: from, sourceLocationName: LOCS[from], destinationLocationId: to, destinationLocationName: LOCS[to],
      notes: '', createdAtIso: nowIso(), createdAt: ts(),
    });
  });
  return true;
}

/** Traspaso de varios productos juntos: se valida todo y se guarda todo junto, o no se guarda nada. */
export async function transferStockBatch(args: { from: Loc; lines: { product: Product; qty: number }[] }) {
  const { from, lines } = args;
  if (!isOnline()) throw new UserError('Para pasar stock entre sucursales hace falta conexión.');
  if (!lines.length) throw new UserError('Agregá al menos un producto.');
  if (lines.length > 200) throw new UserError('Son demasiados productos para un solo traspaso. Hacelo en dos partes.');
  const bad = lines.find((l) => !(l.qty > 0) || Math.round(l.qty) !== l.qty);
  if (bad) throw new UserError(`Revisá la cantidad de “${bad.product.name}”.`);
  const to: Loc = from === 'aimogasta' ? 'olascoaga' : 'aimogasta';
  const groupId = `tgroup_${Date.now()}_${rnd()}`;
  const date = getArgentinaToday(); const iso = nowIso();
  await runTransaction(db, async (tx: any) => {
    const refs = lines.map((l) => doc(db, 'products', l.product.id));
    const snaps: any[] = [];
    for (const r of refs) snaps.push(await tx.get(r));
    const stocks = snaps.map((s: any, i: number) => {
      if (!s.exists()) throw new UserError(`No se encontró “${lines[i].product.name}”.`);
      const st = rawStock(s.data());
      if (st[from] < lines[i].qty) throw new UserError(`“${lines[i].product.name}”: en ${LOCS[from]} hay ${st[from]} y querés pasar ${lines[i].qty}.`);
      return st;
    });
    lines.forEach((l, i) => {
      const st = stocks[i];
      tx.update(refs[i], { ...fullStockUpdate({ ...st, [from]: st[from] - l.qty, [to]: st[to] + l.qty }), updatedAt: ts() });
      const id = `trans_${Date.now()}_${i}_${rnd()}`;
      tx.set(doc(db, 'stock_transfers', id), {
        id, groupId, date, productId: l.product.id, barcode: l.product.barcode, productName: l.product.name, quantity: l.qty,
        sourceLocationId: from, sourceLocationName: LOCS[from], destinationLocationId: to, destinationLocationName: LOCS[to],
        notes: '', createdAtIso: iso, createdAt: ts(),
      });
    });
  });
  return { count: lines.length, units: lines.reduce((t, l) => t + l.qty, 0), to };
}

/* ============================ COMPRAS ============================ */
/**
 * send: unidades que se mandan directo a la otra sucursal (reparto del ingreso).
 * packCost/packUnits: el costo tal como se cargó (ej. $24.000 por 24 unidades); unitCost ya viene dividido.
 */
export interface PurchaseLine { product: Product; qty: number; unitCost: number; margin: number; price: number; suggested: number; send?: number; packCost?: number; packUnits?: number }

/**
 * orderTotal: total de la factura cargado a mano. Es lo que queda en la cuenta del proveedor aunque
 * no coincida con la suma de los productos (descuentos, promociones, flete). Los costos de cada
 * producto se guardan como se cargaron, sin repartir esa diferencia.
 */
export async function createPurchase(args: { providerId: string; providerName: string; loc: Loc; lines: PurchaseLine[]; paid: number; fund?: Fund; favor?: number; orderTotal?: number }) {
  const { providerId, providerName, loc, lines, paid, fund } = args;
  if (!providerId) throw new UserError('Elegí el proveedor.');
  if (!lines.length) throw new UserError('Agregá al menos un producto.');
  const manual = typeof args.orderTotal === 'number';
  if (manual && !(args.orderTotal! > 0)) throw new UserError('El total de la factura tiene que ser mayor a $0.');
  const bad = lines.find((l) => !(l.qty > 0) || !(l.unitCost > 0) || !(l.price > 0));
  if (bad) throw new UserError(`Revisá cantidad, costo y precio de “${bad.product.name}”.`);
  const badSend = lines.find((l) => l.send !== undefined && (!(l.send >= 0) || Math.round(l.send) !== l.send || l.send > l.qty));
  if (badSend) throw new UserError(`“${badSend.product.name}”: no podés mandar más de las ${badSend.qty} que entraron.`);
  const other: Loc = loc === 'aimogasta' ? 'olascoaga' : 'aimogasta';
  const groupId = `tgroup_${Date.now()}_${rnd()}`;
  const itemsTotal = Math.round(lines.reduce((t, l) => t + l.qty * l.unitCost, 0) * 100) / 100;
  const total = manual ? Math.round(args.orderTotal! * 100) / 100 : itemsTotal;
  if (paid < 0 || paid > total + 0.5) throw new UserError('El pago no puede superar el total del ingreso.');
  if (paid > 0 && !fund) throw new UserError('Elegí de dónde salió la plata del pago.');
  const iso = nowIso(); const date = getArgentinaToday();
  const purchaseId = `purch_${Date.now()}_${rnd()}`;
  // Si tenías saldo a favor con el proveedor, cubre lo que queda pendiente (no mueve plata: ya se pagó antes).
  const creditApplied = Math.max(0, Math.min(args.favor || 0, total - paid));
  const covered = paid + creditApplied;
  const pending = Math.max(0, total - covered);
  const status = pending <= 0.5 ? 'PAID' : covered > 0 ? 'PARTIAL' : 'PENDING';
  const b = writeBatch(db);
  const pur: Record<string, any> = {
    id: purchaseId, date, providerId, providerName, createdAt: ts(), createdAtIso: iso, totalAmount: total,
    totalItemsCount: lines.reduce((t, l) => t + l.qty, 0), itemsCount: lines.length, locationId: loc,
    paymentStatus: status, paidAmount: covered, pendingAmount: pending,
  };
  if (creditApplied > 0) pur.creditApplied = creditApplied;
  if (manual) { pur.orderTotalManual = true; pur.itemsTotal = itemsTotal; }
  if (paid > 0 && fund) pur.paidFrom = fund;
  b.set(doc(db, 'purchases', purchaseId), pur);
  for (const l of lines) {
    const iid = `pitem_${Date.now()}_${rnd()}`;
    const item: Record<string, any> = {
      id: iid, productId: l.product.id, barcode: l.product.barcode, name: l.product.name, brand: l.product.brand || '',
      presentation: l.product.presentation || '', category: l.product.category || 'Otros', providerId, providerName, purchaseId,
      quantity: l.qty, unitCost: l.unitCost, totalCost: l.qty * l.unitCost, newCost: l.unitCost, suggestedSalePrice: l.suggested,
      finalSalePrice: l.price, margin: l.margin, purchaseDate: ts(), locationId: loc,
    };
    if (typeof l.product.cost === 'number') item.previousCost = l.product.cost;
    if (typeof l.product.price === 'number') item.previousSalePrice = l.product.price;
    if (l.packUnits && l.packUnits > 1 && l.packCost) { item.packCost = l.packCost; item.packUnits = l.packUnits; }
    const send = l.send || 0;
    if (send > 0) { item.sentToOther = send; item.sentToLocationId = other; }
    b.set(doc(db, 'purchase_items', iid), item);
    if (send > 0) {
      // Reparto: queda registrado también como traspaso, para verlo en el historial de traspasos.
      const tid = `trans_${Date.now()}_${rnd()}`;
      b.set(doc(db, 'stock_transfers', tid), {
        id: tid, groupId, purchaseId, date, productId: l.product.id, barcode: l.product.barcode, productName: l.product.name, quantity: send,
        sourceLocationId: loc, sourceLocationName: LOCS[loc], destinationLocationId: other, destinationLocationName: LOCS[other],
        notes: 'Reparto del ingreso de ' + providerName, createdAtIso: iso, createdAt: ts(),
      });
    }
    const delta = { aimogasta: 0, olascoaga: 0 }; delta[loc] = l.qty - send; delta[other] = send;
    b.update(doc(db, 'products', l.product.id), {
      ...deltaStockUpdate2(l.product, delta),
      currentCost: l.unitCost, lastCost: l.unitCost, costPrice: l.unitCost, salePrice: l.price,
      lastPurchaseDate: ts(), lastSupplierId: providerId, lastSupplierName: providerName, updatedAt: ts(),
    });
  }
  if (paid > 0 && fund) {
    const sid = `spay_${Date.now()}_${rnd()}`;
    b.set(doc(db, 'supplier_payments', sid), {
      id: sid, providerId, providerName, purchaseId, amount: paid, date, paidFrom: fund, locationId: loc,
      notes: `Pago inicial compra #${purchaseId.slice(-6)}`, createdAtIso: iso, createdAt: ts(),
    });
  }
  const r = await runWrite(() => b.commit());
  return { purchaseId, total, paid, creditApplied, queued: r === 'queued' };
}

/**
 * Pasar a la otra sucursal unidades de un ingreso ya confirmado, en cualquier momento.
 * Queda anotado en cada producto del ingreso (sentToOther), igual que el reparto al confirmar,
 * así anular el ingreso sigue descontando de cada sucursal lo que corresponde.
 */
export async function sendPurchaseUnits(args: { purchaseId: string; lines: { itemId: string; qty: number }[] }) {
  const { purchaseId } = args;
  if (!isOnline()) throw new UserError('Para pasar stock entre sucursales hace falta conexión.');
  const lines = args.lines.filter((l) => l.qty > 0);
  if (!lines.length) throw new UserError('Poné cuántas unidades pasás de al menos un producto.');
  if (lines.some((l) => Math.round(l.qty) !== l.qty)) throw new UserError('Las cantidades tienen que ser números enteros.');
  const date = getArgentinaToday(); const iso = nowIso();
  const groupId = `tgroup_${Date.now()}_${rnd()}`;
  let units = 0; let to: Loc = 'olascoaga';
  await runTransaction(db, async (tx: any) => {
    const pRef = doc(db, 'purchases', purchaseId);
    const pSnap = await tx.get(pRef);
    if (!pSnap.exists()) throw new UserError('No se encontró el ingreso.');
    const pd = pSnap.data();
    if (pd.status === 'CANCELLED') throw new UserError('Este ingreso está anulado.');
    const loc: Loc = pd.locationId === 'olascoaga' ? 'olascoaga' : 'aimogasta';
    to = loc === 'aimogasta' ? 'olascoaga' : 'aimogasta';
    const itemSnaps: any[] = [];
    for (const l of lines) itemSnaps.push(await tx.get(doc(db, 'purchase_items', l.itemId)));
    const byProd = new Map<string, { qty: number; name: string; barcode: string }>();
    itemSnaps.forEach((s, i) => {
      if (!s.exists() || s.data().purchaseId !== purchaseId) throw new UserError('Un producto no pertenece a este ingreso.');
      const d = s.data(); const left = (Number(d.quantity) || 0) - (Number(d.sentToOther) || 0);
      if (lines[i].qty > left) throw new UserError(`“${d.name}”: de este ingreso quedan ${left} para pasar.`);
      const x = byProd.get(d.productId) || { qty: 0, name: d.name, barcode: d.barcode || '' };
      x.qty += lines[i].qty; byProd.set(d.productId, x);
    });
    const keys = [...byProd.keys()];
    const prodSnaps: any[] = [];
    for (const k of keys) prodSnaps.push(await tx.get(doc(db, 'products', k)));
    const stocks = prodSnaps.map((s, i) => {
      const x = byProd.get(keys[i])!;
      if (!s.exists()) throw new UserError(`No se encontró “${x.name}”.`);
      const st = rawStock(s.data());
      if (st[loc] < x.qty) throw new UserError(`“${x.name}”: en ${LOCS[loc]} hay ${st[loc]} y querés pasar ${x.qty}.`);
      return st;
    });
    prodSnaps.forEach((s, i) => {
      const x = byProd.get(keys[i])!; const st = stocks[i];
      tx.update(s.ref, { ...fullStockUpdate({ ...st, [loc]: st[loc] - x.qty, [to]: st[to] + x.qty }), updatedAt: ts() });
      const tid = `trans_${Date.now()}_${i}_${rnd()}`;
      tx.set(doc(db, 'stock_transfers', tid), {
        id: tid, groupId, purchaseId, date, productId: keys[i], barcode: x.barcode, productName: x.name, quantity: x.qty,
        sourceLocationId: loc, sourceLocationName: LOCS[loc], destinationLocationId: to, destinationLocationName: LOCS[to],
        notes: 'Pasado desde el ingreso de ' + (pd.providerName || 'proveedor'), createdAtIso: iso, createdAt: ts(),
      });
      units += x.qty;
    });
    itemSnaps.forEach((s, i) => {
      const d = s.data();
      tx.update(s.ref, { sentToOther: (Number(d.sentToOther) || 0) + lines[i].qty, sentToLocationId: to });
    });
  });
  return { units, to };
}

export async function cancelPurchase(purchaseId: string, reason: string) {
  if (!isOnline()) throw new UserError('Para anular un ingreso hace falta conexión.');
  if (!reason.trim()) throw new UserError('Escribí el motivo de la anulación.');
  const [itemsSnap, paysSnap, cashSnap, transSnap] = await Promise.all([
    getDocs(query(collection(db, 'purchase_items'), where('purchaseId', '==', purchaseId))),
    getDocs(query(collection(db, 'supplier_payments'), where('purchaseId', '==', purchaseId))),
    getDocs(query(collection(db, 'cash_movements'), where('purchaseId', '==', purchaseId))),
    getDocs(query(collection(db, 'stock_transfers'), where('purchaseId', '==', purchaseId))),
  ]);
  const iso = nowIso();
  const cancel = { status: 'CANCELLED', cancelledAt: ts(), cancelledAtIso: iso, cancellationReason: reason.trim() };
  let returned = 0;
  await runTransaction(db, async (tx: any) => {
    const pRef = doc(db, 'purchases', purchaseId);
    const pSnap = await tx.get(pRef);
    if (!pSnap.exists()) throw new UserError('No se encontró el ingreso.');
    if (pSnap.data().status === 'CANCELLED') throw new UserError('Este ingreso ya estaba anulado.');
    const loc: Loc = pSnap.data().locationId === 'olascoaga' ? 'olascoaga' : 'aimogasta';
    const items = itemsSnap.docs.map((d: any) => d.data());
    const other: Loc = loc === 'aimogasta' ? 'olascoaga' : 'aimogasta';
    // agrupar por producto (qty: lo que quedó en la sucursal del ingreso; sent: lo que se repartió a la otra)
    const byProd = new Map<string, { qty: number; sent: number; name: string }>();
    for (const it of items) {
      const x = byProd.get(it.productId) || { qty: 0, sent: 0, name: it.name };
      const s = Number(it.sentToOther) || 0;
      x.qty += (Number(it.quantity) || 0) - s; x.sent += s; byProd.set(it.productId, x);
    }
    const prodSnaps: any[] = [];
    for (const pid of byProd.keys()) prodSnaps.push(await tx.get(doc(db, 'products', pid)));
    const paySnaps: any[] = [];
    for (const d of paysSnap.docs) paySnaps.push(await tx.get(d.ref));
    const cashSnaps: any[] = [];
    for (const d of cashSnap.docs) cashSnaps.push(await tx.get(d.ref));
    // validar todo antes de escribir
    const keys = [...byProd.keys()];
    prodSnaps.forEach((s, i) => {
      if (!s.exists()) return;
      const st = rawStock(s.data()); const x = byProd.get(keys[i])!;
      if (st[loc] < x.qty) throw new UserError(`No se puede anular: de “${x.name}” quedan ${st[loc]} en ${LOCS[loc]} y entraron ${x.qty}.`);
      if (st[other] < x.sent) throw new UserError(`No se puede anular: de “${x.name}” quedan ${st[other]} en ${LOCS[other]} y se mandaron ${x.sent}.`);
    });
    const transSnaps: any[] = [];
    for (const d of transSnap.docs) transSnaps.push(await tx.get(d.ref));
    prodSnaps.forEach((s, i) => {
      if (!s.exists()) return;
      const st = rawStock(s.data()); const x = byProd.get(keys[i])!;
      tx.update(s.ref, { ...fullStockUpdate({ ...st, [loc]: st[loc] - x.qty, [other]: st[other] - x.sent }), updatedAt: ts() });
    });
    for (const s of transSnaps) if (s.exists() && s.data().status !== 'CANCELLED') tx.update(s.ref, cancel);
    for (const s of paySnaps) if (s.exists() && s.data().status !== 'CANCELLED') { returned += Number(s.data().amount) || 0; tx.update(s.ref, cancel); }
    for (const s of cashSnaps) if (s.exists() && s.data().status !== 'CANCELLED') tx.update(s.ref, cancel);
    for (const d of itemsSnap.docs) tx.update(d.ref, cancel);
    tx.update(pRef, { ...cancel, paidAmount: 0, pendingAmount: 0 });
  });
  return { returned };
}

/** Pago a proveedor: se aplica a los ingresos pendientes del más viejo al más nuevo. */
export async function payProvider(args: { providerId: string; providerName: string; amount: number; fund: Fund; loc: Loc; debt: number; purchases: Purchase[] }) {
  const { providerId, providerName, amount, fund, loc, debt, purchases } = args;
  if (!isOnline()) throw new UserError('Para registrar un pago a proveedor hace falta conexión.');
  if (!(amount > 0)) throw new UserError('Ingresá el importe.');
  if (!fund) throw new UserError('Elegí de dónde sale la plata.');
  const open = purchases.filter((p) => p.status !== 'CANCELLED' && p.total - p.paidAmount > 0.5).sort((a, b) => (a.createdAt || a.date).localeCompare(b.createdAt || b.date));
  const iso = nowIso(); const date = getArgentinaToday();
  await runTransaction(db, async (tx: any) => {
    const snaps: any[] = [];
    for (const p of open) snaps.push(await tx.get(doc(db, 'purchases', p.id)));
    let left = amount;
    snaps.forEach((s) => {
      if (left <= 0 || !s.exists()) return;
      const d = s.data(); const total = Number(d.totalAmount) || 0; const prev = Number(d.paidAmount) || 0;
      const x = Math.min(left, total - prev); if (x <= 0) return;
      left -= x;
      const next = prev + x; const pend = Math.max(0, total - next);
      tx.update(s.ref, { paidAmount: next, pendingAmount: pend, paymentStatus: pend <= 0.5 ? 'PAID' : 'PARTIAL', updatedAt: ts() });
      const sid = `spay_${Date.now()}_${rnd()}`;
      tx.set(doc(db, 'supplier_payments', sid), { id: sid, providerId, providerName, purchaseId: s.id, amount: x, date, paidFrom: fund, locationId: loc, notes: 'Pago a proveedor', createdAtIso: iso, createdAt: ts() });
    });
    if (left > 0.5) {
      const sid = `spay_${Date.now()}_${rnd()}`;
      tx.set(doc(db, 'supplier_payments', sid), { id: sid, providerId, providerName, amount: left, date, paidFrom: fund, locationId: loc, notes: debt > 0.5 ? 'Pago a cuenta (queda a favor)' : 'Pago adelantado (queda a favor)', createdAtIso: iso, createdAt: ts() });
    }
  });
  return true;
}

export async function createProvider(name: string, phone: string) {
  const clean = name.trim();
  if (!clean) throw new UserError('Escribí el nombre del proveedor.');
  const id = `prov_${Date.now()}_${rnd()}`;
  const data: Record<string, any> = { name: clean, createdAt: ts(), updatedAt: ts() };
  if (phone.trim()) data.phone = phone.trim();
  await runWrite(() => setDoc(doc(db, 'providers', id), data));
  return id;
}

/* ============================ CAJA ============================ */
export async function createExpense(args: { category: string; description: string; amount: number; fund: Fund; loc: Loc }) {
  const { category, description, amount, fund, loc } = args;
  if (!(amount > 0)) throw new UserError('Ingresá el importe.');
  if (!description.trim()) throw new UserError('Escribí un detalle del gasto.');
  if (!fund) throw new UserError('Elegí de dónde salió la plata.');
  const id = `exp_${Date.now()}_${rnd()}`;
  return runWrite(() => setDoc(doc(db, 'expenses', id), {
    id, category, description: description.trim(), amount, date: getArgentinaToday(),
    paymentMethod: fund === 'mercado_pago' ? 'mercado_pago' : fund === 'transfer' ? 'transfer' : 'cash',
    paidFrom: fund, locationId: loc, notes: '', recurrent: false, createdAt: ts(), updatedAt: ts(),
  }));
}
export async function cancelExpense(id: string, reason: string) {
  if (!isOnline()) throw new UserError('Para anular un gasto hace falta conexión.');
  const why = (reason || 'Anulado desde Caja').trim(); const iso = nowIso();
  const cashSnap = await getDocs(query(collection(db, 'cash_movements'), where('sourceId', '==', id)));
  const cancel = { status: 'CANCELLED', cancelledAt: ts(), cancelledAtIso: iso, cancellationReason: why };
  await runTransaction(db, async (tx: any) => {
    const ref = doc(db, 'expenses', id);
    const s = await tx.get(ref);
    if (!s.exists()) throw new UserError('No se encontró el gasto.');
    if (s.data().status === 'CANCELLED') throw new UserError('Este gasto ya estaba anulado.');
    const cs: any[] = [];
    for (const d of cashSnap.docs) cs.push(await tx.get(d.ref));
    for (const c of cs) if (c.exists() && c.data().status !== 'CANCELLED') tx.update(c.ref, cancel);
    tx.update(ref, { ...cancel, updatedAt: ts() });
  });
  return true;
}
/** Indicar de dónde salió la plata de un gasto viejo que no lo tenía guardado. */
export async function setExpenseFund(id: string, fund: Fund) {
  await runWrite(() => updateDoc(doc(db, 'expenses', id), {
    paidFrom: fund, paymentMethod: fund === 'mercado_pago' ? 'mercado_pago' : fund === 'transfer' ? 'transfer' : 'cash', updatedAt: ts(),
  }));
}
/**
 * Ajustar saldo de caja general: guarda la diferencia entre lo que tenés de verdad y lo que dice la app
 * como movimiento manual "Ajuste de saldo" (efectivo de caja general y/o Mercado Pago general).
 * No es venta ni gasto: no cambia los reportes. Se puede anular.
 */
export async function adjustGeneralBalance(args: { realCash: number; appCash: number; realMp: number; appMp: number; note: string; loc: Loc }) {
  if (!isOnline()) throw new UserError('Para ajustar el saldo hace falta conexión.');
  const { realCash, appCash, realMp, appMp, loc } = args;
  if (!(realCash >= 0) || !(realMp >= 0)) throw new UserError('Ingresá los saldos reales (pueden ser 0).');
  const iso = nowIso(); const date = getArgentinaToday();
  const note = args.note.trim() || 'Ajuste para llevar el saldo a lo real';
  const b = writeBatch(db);
  let count = 0;
  const add = (diff: number, fund: 'caja_general' | 'mercado_pago', real: number, app: number) => {
    const amount = Math.round(diff * 100) / 100;
    if (Math.abs(amount) < 0.01) return;
    const id = `mov_adj_${Date.now()}_${rnd()}`;
    const docData: Record<string, any> = {
      id, type: amount > 0 ? 'INCOME' : 'EXPENSE', amount: Math.abs(amount), paymentMethod: fund === 'mercado_pago' ? 'mercado_pago' : 'cash',
      description: 'Ajuste de saldo (' + (fund === 'mercado_pago' ? 'Mercado Pago general' : 'efectivo de caja general') + ')',
      date, sourceType: 'MANUAL', sourceId: id, locationId: loc, paidFrom: fund, originFund: fund,
      notes: note + ' · la app decía ' + app.toFixed(2) + ', real ' + real.toFixed(2), adjustment: true, createdAtIso: iso, createdAt: ts(),
    };
    if (fund === 'caja_general') docData.cashRegisterType = 'caja_general'; // Firestore no acepta valores undefined
    b.set(doc(db, 'cash_movements', id), docData);
    count++;
  };
  add(realCash - appCash, 'caja_general', realCash, appCash);
  add(realMp - appMp, 'mercado_pago', realMp, appMp);
  if (!count) throw new UserError('Los saldos ya coinciden con lo que dice la app. No hay nada para ajustar.');
  await b.commit();
  return count;
}
/** Anular un movimiento manual (por ejemplo un ajuste de saldo cargado mal). */
export async function cancelManualMovement(id: string) {
  if (!isOnline()) throw new UserError('Para anular hace falta conexión.');
  await updateDoc(doc(db, 'cash_movements', id), { status: 'CANCELLED', cancelledAt: ts(), cancelledAtIso: nowIso(), cancellationReason: 'Anulado desde Caja general' });
  return true;
}

/** Asignar sucursal a un registro que quedó guardado con "Todas". */
export async function setRecordLocation(col: 'expenses' | 'cash_movements' | 'cash_closures', id: string, loc: Loc) {
  await runWrite(() => updateDoc(doc(db, col, id), { locationId: loc }));
}

/**
 * Cierre de caja: guarda el arqueo (efectivo y Mercado Pago) y pasa solo el efectivo contado a caja general.
 * El pase usa el mismo tipo de movimiento que ya usaba la app ("Pase de recaudación a Caja General").
 */
export async function closeCash(args: { loc: Loc; expectedCash: number; countedCash: number; expectedMp: number; countedMp: number; cashIn: number; mpIn: number; transferIn: number; notes: string; date?: string }) {
  const { loc, expectedCash, countedCash, expectedMp, countedMp, notes } = args;
  if (!(countedCash >= 0)) throw new UserError('Ingresá el efectivo que contaste.');
  const iso = nowIso(); const todayStr = getArgentinaToday();
  // Cierre de un día anterior que quedó sin cerrar: se guarda con la fecha de ese día.
  const date = args.date && /^\d{4}-\d{2}-\d{2}$/.test(args.date) && args.date < todayStr ? args.date : todayStr;
  const late = date !== todayStr;
  const closureId = `closure_${Date.now()}_${rnd()}`;
  const transferId = countedCash > 0 ? `mov_trans_gen_${Date.now()}_${rnd()}` : '';
  const b = writeBatch(db);
  const closure: Record<string, any> = {
    id: closureId, date, expectedCash, countedCash, difference: countedCash - expectedCash, locationId: loc, notes: notes.trim(),
    createdAtIso: iso, createdAt: ts(), cashCollected: args.cashIn, mercadoPagoCollected: args.mpIn, transferCollected: args.transferIn,
    totalCollected: args.cashIn + args.mpIn + args.transferIn, expectedMp, countedMp,
  };
  if (transferId) closure.autoTransferId = transferId;
  if (late) { closure.lateClosure = true; closure.closedOn = todayStr; }
  b.set(doc(db, 'cash_closures', closureId), closure);
  if (transferId) {
    b.set(doc(db, 'cash_movements', transferId), {
      id: transferId, type: 'EXPENSE', amount: countedCash, paymentMethod: 'cash', description: 'Pase de recaudación a Caja General (cierre de caja)',
      date, sourceType: 'INTERNAL_TRANSFER', sourceId: transferId, locationId: loc, originFund: 'caja_diaria', destinationFund: 'caja_general',
      cashRegisterType: 'caja_general', paidFrom: 'caja_diaria', closureId, notes: late ? 'Pase al aprobar el cierre pendiente del ' + date.split('-').reverse().join('/') : 'Pase automático al cerrar la caja', createdAtIso: iso, createdAt: ts(),
    });
  }
  return runWrite(() => b.commit());
}
export async function cancelClosure(closureId: string, transferId: string | undefined, reason: string) {
  if (!reason.trim()) throw new UserError('Escribí el motivo.');
  const iso = nowIso();
  const cancel = { status: 'CANCELLED', cancelledAt: ts(), cancelledAtIso: iso, cancellationReason: reason.trim() };
  const b = writeBatch(db);
  b.update(doc(db, 'cash_closures', closureId), cancel);
  if (transferId) b.update(doc(db, 'cash_movements', transferId), cancel);
  return runWrite(() => b.commit());
}
