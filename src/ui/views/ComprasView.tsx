import React, { useMemo, useState } from 'react';
import { DEFAULT_MARGIN, Fund, FUND_LABEL, Loc, LOCS, MARGINS, otherLoc, PAY_FUNDS, Product, PurchaseItem } from '../../core/model';
import { fdate, money, parseAmount, priceFromCost, providerAccount, purchaseState } from '../../core/calc';
import { useData } from '../../data/DataContext';
import { cancelPurchase, createPurchase, sendPurchaseUnits } from '../../data/ops';
import { AmountInput, Icon, LocName, Modal, useRun, useToast } from '../common';
import { ProductFormModal } from '../ProductForm';
import { ScannerModal } from '../SaleDetail';
import type { ShellApi } from '../Shell';

/** cost: costo cargado por "units" unidades (ej. $24.000 por 24). El costo unitario es cost / units. */
interface PLine { pid: string; qty: string; cost: string; units: string; margin: number; custom: boolean; price: string; edited: boolean; send: string }
const unitsOf = (l: PLine) => { const u = Math.round(parseAmount(l.units)); return u > 0 ? u : 1; };
const unitCostOf = (l: PLine) => Math.round((parseAmount(l.cost) / unitsOf(l)) * 100) / 100;
const STATE: Record<string, [string, string]> = { PAID: ['Pagado', 'p-ok'], PARTIAL: ['Pago parcial', 'p-warn'], PENDING: ['Pendiente', 'p-bad'], CANCELLED: ['Anulado', 'p-neu'] };

export const ComprasView: React.FC<{ api: ShellApi }> = ({ api }) => {
  const { data } = useData();
  const toast = useToast();
  const { run, busy } = useRun();
  const loc = api.loc;
  const other = otherLoc(loc);
  const [split, setSplit] = useState(false);
  // Total de la factura a mano (opcional): si se completa, es lo que queda en la cuenta del proveedor.
  const [orderTotal, setOrderTotal] = useState('');
  const [providerId, setProviderId] = useState('');
  const [q, setQ] = useState('');
  const [lines, setLines] = useState<PLine[]>([]);
  const [payMode, setPayMode] = useState<'all' | 'partial' | 'pending'>('all');
  const [partial, setPartial] = useState('');
  const [fund, setFund] = useState<Fund | ''>('');
  const [modal, setModal] = useState<null | { kind: 'new'; code?: string } | { kind: 'detail'; id: string } | { kind: 'scan' }>(null);
  const byId = useMemo(() => new Map(data.products.map((p) => [p.id, p])), [data.products]);

  const results = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return [];
    return data.products.filter((p) => !p.archived && (p.name.toLowerCase().includes(s) || p.barcode.includes(s) || p.brand.toLowerCase().includes(s))).slice(0, 6);
  }, [q, data.products]);

  const addProduct = (p: Product) => {
    setLines((ls) => ls.some((l) => l.pid === p.id) ? ls : [...ls, { pid: p.id, qty: '1', cost: p.cost ? String(p.cost) : '', margin: DEFAULT_MARGIN, custom: false, price: p.cost ? String(priceFromCost(p.cost, DEFAULT_MARGIN)) : '', edited: false, send: '', units: '1' }]);
    setQ('');
  };
  const [pendingAdd, setPendingAdd] = useState<string | null>(null);
  React.useEffect(() => { if (pendingAdd) { const p = byId.get(pendingAdd); if (p) { addProduct(p); setPendingAdd(null); } } }, [pendingAdd, byId]);

  const onCode = (code: string) => {
    const c = code.trim(); if (!c) return;
    const p = data.products.find((x) => !x.archived && x.barcode === c);
    if (p) return addProduct(p);
    if (/^\d{6,14}$/.test(c)) { setQ(''); setModal({ kind: 'new', code: c }); }
    else if (results.length === 1) addProduct(results[0]);
  };

  const upd = (i: number, patch: Partial<PLine>) => setLines((ls) => ls.map((l, k) => {
    if (k !== i) return l;
    const n = { ...l, ...patch };
    if (!n.edited && ('cost' in patch || 'margin' in patch || 'units' in patch)) n.price = String(priceFromCost(unitCostOf(n), n.margin) || '');
    return n;
  }));

  const itemsSum = Math.round(lines.reduce((t, l) => t + parseAmount(l.qty) * unitCostOf(l), 0) * 100) / 100;
  const manualTotal = parseAmount(orderTotal);
  const total = manualTotal > 0 ? manualTotal : itemsSum;
  const paid = payMode === 'all' ? total : payMode === 'partial' ? parseAmount(partial) : 0;
  const provider = data.providers.find((v) => v.id === providerId);
  const favor = providerId ? providerAccount(data, providerId).favor : 0;
  const favorUse = Math.max(0, Math.min(favor, total - paid));

  const sendOf = (l: PLine) => (split ? Math.round(parseAmount(l.send)) || 0 : 0);
  const badSend = split && lines.some((l) => sendOf(l) < 0 || sendOf(l) > Math.round(parseAmount(l.qty)));
  const totalSend = lines.reduce((t, l) => t + Math.max(0, sendOf(l)), 0);

  const save = () => {
    if (badSend) return toast('Revisá las cantidades que van a ' + LOCS[other] + ': no pueden superar lo que entró.', 'err');
    if (payMode === 'partial' && !(paid > 0 && paid < total)) return toast('El pago parcial tiene que ser mayor a $0 y menor al total.', 'err');
    run(() => createPurchase({
      providerId, providerName: provider?.name || '', loc, paid, fund: paid > 0 ? (fund || undefined) : undefined, favor,
      orderTotal: manualTotal > 0 ? manualTotal : undefined,
      lines: lines.map((l) => { const product = byId.get(l.pid)!; const cost = unitCostOf(l); return { product, qty: Math.round(parseAmount(l.qty)), unitCost: cost, margin: l.margin, price: parseAmount(l.price), suggested: priceFromCost(cost, l.margin), send: sendOf(l) > 0 ? sendOf(l) : undefined, packCost: parseAmount(l.cost), packUnits: unitsOf(l) }; }),
    }), (r) => 'Ingreso confirmado: ' + money(r.total) + (r.creditApplied > 0 ? ' · se usaron ' + money(r.creditApplied) + ' de saldo a favor' : '') + (r.paid + r.creditApplied < r.total - 0.5 ? ' · queda debiendo ' + money(r.total - r.paid - r.creditApplied) : ' · pagado') + (totalSend > 0 ? ' · ' + totalSend + (totalSend === 1 ? ' unidad pasó a ' : ' unidades pasaron a ') + LOCS[other] : '') + (r.queued ? ' · guardado en este equipo' : ''))
      .then((r) => { if (r) { setLines([]); setSplit(false); setOrderTotal(''); setPayMode('all'); setPartial(''); setFund(''); setProviderId(''); } });
  };

  const hist = [...data.purchases].sort((a, b) => (b.createdAt || b.date).localeCompare(a.createdAt || a.date)).slice(0, 60);

  return (
    <>
      <div className="ds-row spread"><div><h1>Ingreso de mercadería</h1><div className="muted">Entra al stock de <LocName loc={loc} />{split ? <> y se reparte con <LocName loc={other} /></> : null}</div></div></div>
      <div className="ds-panel">
        <div className="ds-grid g2" style={{ marginBottom: 12 }}>
          <label className="ds-field"><span>Proveedor</span>
            <select id="pur-prov" value={providerId} onChange={(e) => setProviderId(e.target.value)}>
              <option value="">Elegí el proveedor</option>
              {data.providers.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
            </select>
          </label>
          <div className="ds-field"><span>Agregar producto</span>
            <div className="ds-row" style={{ flexWrap: 'nowrap' }}>
              <input id="pur-q" type="search" autoComplete="off" placeholder="Buscar o escanear código" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); onCode(q); } }} />
              <button className="ds-btn" onClick={() => setModal({ kind: 'scan' })} title="Escanear con la cámara"><Icon name="scan" /></button>
            </div>
            {q.trim() && (
              <div className="ds-results">
                {results.map((p) => <button key={p.id} onClick={() => addProduct(p)}><span style={{ flex: 1, minWidth: 0 }} className="trunc">{p.name}</span><span className="small muted">Costo {p.cost ? money(p.cost) : '—'}</span></button>)}
                <button onClick={() => { setModal({ kind: 'new', code: /^\d{6,14}$/.test(q.trim()) ? q.trim() : undefined }); setQ(''); }}><span style={{ color: 'var(--accent)', fontWeight: 700 }}>+ Producto nuevo</span></button>
              </div>
            )}
          </div>
        </div>

        <label className="ds-splitopt">
          <input id="pur-split" type="checkbox" checked={split} onChange={(e) => setSplit(e.target.checked)} />
          <span><b>Repartir con {LOCS[other]}</b><span className="small muted"> · en cada producto ponés cuántas unidades van a {LOCS[other]} y se pasan al confirmar el ingreso</span></span>
        </label>
        {!lines.length ? <div className="ds-empty">Agregá los productos que entraron. Cargás el costo (si viene por bulto, el del bulto y cuántas unidades trae) y la app calcula el costo por unidad y el precio con el margen que elijas.</div> : (
          <>
            <div className="ds-pline hide-m" style={{ padding: '0 0 6px' }}><span className="ds-label">Producto</span><span className="ds-label">Cant.</span><span className="ds-label">Costo · por unidades</span><span className="ds-label">Margen de ganancia</span><span className="ds-label">Precio de venta</span><span /></div>
            {lines.map((l, i) => {
              const p = byId.get(l.pid); if (!p) return null;
              const c = unitCostOf(l); const prev = p.cost; const nU = unitsOf(l);
              const pct = prev && c > 0 && c !== prev ? Math.round(((c - prev) / prev) * 100) : 0;
              return (
                <div className="ds-pline" key={l.pid}>
                  <div className="pn" style={{ minWidth: 0 }}><div className="trunc" style={{ fontWeight: 600 }}>{p.name}</div><div className="small muted">Precio actual {p.price ? money(p.price) : 'sin precio'} · stock {LOCS[loc]} {p.stock[loc]} · {LOCS[other]} {p.stock[other]}</div>
                    {split && (() => {
                      const q = Math.round(parseAmount(l.qty)) || 0; const sd = sendOf(l); const over = sd > q;
                      return (
                        <div className="ds-sendrow">
                          <span className="small">A {LOCS[other]}</span>
                          <AmountInput id={'ps-' + i} value={l.send} onChange={(v) => upd(i, { send: v })} placeholder="0" ariaLabel={'Unidades que van a ' + LOCS[other]} className={over ? 'bad' : ''} />
                          {q > 1 && <button className="ds-btn ghost sm" onClick={() => upd(i, { send: String(Math.floor(q / 2)) })}>Mitad</button>}
                          <span className="small" style={over ? { color: 'var(--danger)', fontWeight: 600 } : { color: 'var(--muted)' }}>{over ? 'Entraron solo ' + q : 'Quedan ' + (q - sd) + ' en ' + LOCS[loc]}</span>
                        </div>
                      );
                    })()}
                  </div>
                  <AmountInput id={'pq-' + i} value={l.qty} onChange={(v) => upd(i, { qty: v })} ariaLabel="Cantidad" />
                  <div className="ds-costcell">
                    <div className="ds-costper">
                      <AmountInput id={'pc-' + i} value={l.cost} onChange={(v) => upd(i, { cost: v })} placeholder="Costo" ariaLabel="Costo" />
                      <span className="small muted">por</span>
                      <AmountInput id={'pu-' + i} value={l.units} onChange={(v) => upd(i, { units: v })} placeholder="1" ariaLabel="Unidades que trae ese costo" />
                      <span className="small muted">u.</span>
                    </div>
                    {nU > 1 && c > 0 && <div className="small" style={{ fontWeight: 600 }}>= {money(c)} por unidad</div>}
                    {prev && c > 0 && c !== prev && (c > prev
                      ? <div className="ds-costchg down">▲ Subió {pct}% (antes {money(prev)})</div>
                      : <div className="ds-costchg up">▼ Bajó {Math.abs(pct)}% (antes {money(prev)})</div>)}
                  </div>
                  <div className="ds-margins">
                    {MARGINS.map((m) => <button key={m} className={l.margin === m && !l.custom ? 'on' : ''} onClick={() => upd(i, { margin: m, custom: false, edited: false })}>{m}%</button>)}
                    <AmountInput id={'pm-' + i} value={l.custom ? String(l.margin) : ''} placeholder="Otro %" ariaLabel="Otro margen"
                      onChange={(v) => { const m = parseAmount(v); if (m > 0 && m < 90) upd(i, { margin: m, custom: true, edited: false }); else if (v === '') upd(i, { margin: DEFAULT_MARGIN, custom: false, edited: false }); }} />
                  </div>
                  <div>
                    <AmountInput id={'pp-' + i} value={l.price} onChange={(v) => upd(i, parseAmount(v) > 0 ? { price: v, edited: true } : { price: v, edited: false })} ariaLabel="Precio de venta" className="strong" />
                    <div className="small muted">{l.edited ? 'Precio a mano' : 'Calculado con ' + l.margin + '%'}</div>
                  </div>
                  <button className="ds-btn ghost sm" onClick={() => setLines((ls) => ls.filter((_, k) => k !== i))} aria-label="Quitar">✕</button>
                </div>
              );
            })}
          </>
        )}

        <div className="ds-grid g2" style={{ marginTop: 16, alignItems: 'start' }}>
          <div>
            <div className="ds-label" style={{ marginBottom: 6 }}>Pago al proveedor</div>
            <div className="ds-chips">{([['all', 'Pagué todo'], ['partial', 'Pagué una parte'], ['pending', 'Queda pendiente']] as const).map(([k, l]) => <button key={k} className={'ds-chip ' + (payMode === k ? 'on' : '')} onClick={() => setPayMode(k)}>{l}</button>)}</div>
            <div className="ds-col" style={{ marginTop: 10 }}>
              {payMode === 'partial' && <label className="ds-field"><span>¿Cuánto pagaste?</span><AmountInput id="pur-partial" value={partial} onChange={setPartial} /></label>}
              {payMode !== 'pending'
                ? <div className="ds-field"><span>¿De dónde salió la plata? (obligatorio)</span><div className="ds-chips">{PAY_FUNDS.map((k) => <button key={k} className={'ds-chip ' + (fund === k ? 'on' : '')} onClick={() => setFund(k)}>{FUND_LABEL[k]}</button>)}</div></div>
                : <div className="ds-note">{favorUse > 0.5 ? (favorUse >= total - 0.5 ? 'Se cubre todo con tu saldo a favor.' : 'Se usan ' + money(favorUse) + ' de tu saldo a favor y el resto queda como deuda.') : 'El total queda como deuda en la cuenta del proveedor.'}</div>}
              {favor > 0.5 && <div className="ds-note" style={{ color: 'var(--cash)' }}>Tenés {money(favor)} a favor con este proveedor.{payMode === 'all' ? ' Si no lo pagaste con plata, elegí “Queda pendiente” y se cubre con ese saldo.' : payMode === 'partial' && favorUse > 0.5 ? ' Se usan ' + money(favorUse) + ' para lo que no pagaste.' : ''}</div>}
            </div>
          </div>
          <div className="ds-panel soft">
            <div className="ds-cmp"><span>Suma de los productos</span><b className="num">{money(itemsSum)}</b></div>
            <label className="ds-field" style={{ margin: '8px 0' }}><span>Total de la factura (opcional)</span><AmountInput id="pur-total" value={orderTotal} onChange={setOrderTotal} placeholder={itemsSum > 0 ? 'Igual a la suma: ' + money(itemsSum) : 'Lo que dice la factura'} /></label>
            {manualTotal > 0 && Math.abs(manualTotal - itemsSum) >= 0.5 && <div className="small muted" style={{ marginBottom: 6 }}>{manualTotal < itemsSum ? 'La factura es ' + money(itemsSum - manualTotal) + ' menos que la suma (descuentos o promociones).' : 'La factura es ' + money(manualTotal - itemsSum) + ' más que la suma (flete u otros cargos).'} A la cuenta del proveedor va el total de la factura; los costos de los productos quedan como los cargaste.</div>}
            <div className="ds-cmp"><span>Total del ingreso</span><b className="num" style={{ fontSize: '1.3rem' }}>{money(total)}</b>
              {split && <><span>Unidades que van a {LOCS[other]}</span><b className="num">{totalSend}</b></>}</div>
            <button className="ds-btn pri ds-confirm" style={{ marginTop: 12 }} disabled={busy || !lines.length} onClick={save}>{busy ? 'Guardando…' : 'Confirmar ingreso'}</button>
          </div>
        </div>
      </div>

      <div className="ds-panel">
        <div className="ds-panel-h"><h2>Ingresos registrados</h2></div>
        {hist.length ? (
          <div className="ds-tbl"><table>
            <thead><tr><th>Fecha</th><th>Proveedor</th><th className="hide-m">Sucursal</th><th className="r">Total</th><th className="r hide-m">Pagado</th><th>Estado</th></tr></thead>
            <tbody>{hist.map((p) => { const st = STATE[purchaseState(p)]; return (
              <tr key={p.id} className={'click ' + (p.status === 'CANCELLED' ? 'cancel' : '')} onClick={() => setModal({ kind: 'detail', id: p.id })}>
                <td className="num">{fdate(p.date)}</td><td>{p.providerName}</td><td className="hide-m">{LOCS[p.loc]}</td>
                <td className="r num">{money(p.total)}</td><td className="r num hide-m">{money(p.paidAmount)}</td><td><span className={'ds-pill ' + st[1]}>{st[0]}</span></td>
              </tr>); })}</tbody>
          </table></div>
        ) : <div className="ds-empty">Todavía no hay ingresos registrados.</div>}
      </div>

      {modal?.kind === 'scan' && <ScannerModal onClose={() => setModal(null)} onCode={onCode} />}
      {modal?.kind === 'new' && <ProductFormModal loc={loc} initialBarcode={modal.code} hideStock onClose={() => setModal(null)} onSaved={(id) => setPendingAdd(id)} />}
      {modal?.kind === 'detail' && <PurchaseDetail id={modal.id} onClose={() => setModal(null)} />}
    </>
  );
};

/** Pasar a la otra sucursal unidades de este ingreso, en cualquier momento después de confirmarlo. */
const SendUnits: React.FC<{ purchaseId: string; from: Loc; items: PurchaseItem[] }> = ({ purchaseId, from, items }) => {
  const { data } = useData();
  const { run, busy } = useRun();
  const [open, setOpen] = useState(false);
  const [qty, setQty] = useState<Record<string, string>>({});
  const to = otherLoc(from);
  const rows = items.map((i) => {
    const prod = data.products.find((x) => x.id === i.productId);
    const left = Math.max(0, i.qty - (i.sent || 0));
    const stockFrom = prod ? prod.stock[from] : 0;
    const max = Math.max(0, Math.min(left, stockFrom));
    const n = Math.round(parseAmount(qty[i.id] || '')) || 0;
    return { i, prod, left, stockFrom, max, n, bad: n < 0 || n > max };
  }).filter((r) => r.left > 0);
  const total = rows.reduce((t, r) => t + (r.n > 0 ? r.n : 0), 0);
  const anyBad = rows.some((r) => r.bad);
  const set = (id: string, v: string) => setQty((q) => ({ ...q, [id]: v }));
  if (!open) return <button id="pd-send-open" className="ds-btn" style={{ alignSelf: 'flex-start' }} onClick={() => setOpen(true)}>Pasar unidades a {LOCS[to]}</button>;
  return (
    <div className="ds-panel soft">
      <b>Pasar unidades a {LOCS[to]}</b>
      <div className="small muted" style={{ margin: '2px 0 8px' }}>Poné cuántas unidades de cada producto pasan de {LOCS[from]} a {LOCS[to]}. Las que dejes vacías no se mueven.</div>
      <div className="ds-list">
        {rows.map((r, k) => (
          <div className="ds-li ds-tline" key={r.i.id}>
            <div className="grow" style={{ minWidth: 0 }}>
              <div className="trunc" style={{ fontWeight: 600 }}>{r.i.name}</div>
              <div className="small muted">Del ingreso quedan {r.left} por pasar · hoy hay {r.stockFrom} en {LOCS[from]}{r.prod ? ' y ' + r.prod.stock[to] + ' en ' + LOCS[to] : ''}</div>
              {r.bad && <div className="small" style={{ color: 'var(--danger)', fontWeight: 600 }}>{r.max <= 0 ? 'No hay unidades para pasar.' : 'Podés pasar hasta ' + r.max + '.'}</div>}
            </div>
            <div className="ds-row" style={{ gap: 4, flexWrap: 'nowrap' }}>
              <AmountInput id={'sd-' + k} value={qty[r.i.id] || ''} onChange={(v) => set(r.i.id, v)} placeholder="0" ariaLabel={'Unidades de ' + r.i.name + ' que pasan'} className={r.bad ? 'bad' : ''} />
              {r.max > 1 && <button className="ds-btn ghost sm" onClick={() => set(r.i.id, String(Math.floor(r.max / 2)))}>Mitad</button>}
              {r.max > 0 && <button className="ds-btn ghost sm" onClick={() => set(r.i.id, String(r.max))}>Todo</button>}
            </div>
          </div>
        ))}
      </div>
      <div className="ds-row spread" style={{ marginTop: 10 }}>
        <span className="muted">{total > 0 ? <><b className="num">{total}</b> {total === 1 ? 'unidad pasa' : 'unidades pasan'} a {LOCS[to]}</> : ''}</span>
        <div className="ds-row">
          <button className="ds-btn ghost" onClick={() => { setOpen(false); setQty({}); }}>Cancelar</button>
          <button id="pd-send" className="ds-btn pri" disabled={busy || !total || anyBad}
            onClick={() => run(() => sendPurchaseUnits({ purchaseId, lines: rows.filter((r) => r.n > 0).map((r) => ({ itemId: r.i.id, qty: r.n })) }),
              (res) => 'Listo: ' + res.units + (res.units === 1 ? ' unidad pasó a ' : ' unidades pasaron a ') + LOCS[res.to] + '.')
              .then((res) => { if (res) { setQty({}); setOpen(false); } })}>{busy ? 'Pasando…' : 'Pasar unidades'}</button>
        </div>
      </div>
    </div>
  );
};

const PurchaseDetail: React.FC<{ id: string; onClose: () => void }> = ({ id, onClose }) => {
  const { data } = useData();
  const { run, busy } = useRun();
  const [reason, setReason] = useState('');
  const p = data.purchases.find((x) => x.id === id);
  if (!p) return null;
  const items = data.purchaseItems.filter((i) => i.purchaseId === id);
  const pays = data.spays.filter((x) => x.purchaseId === id);
  const activePays = pays.filter((x) => x.status !== 'CANCELLED');
  const st = STATE[purchaseState(p)];
  const anySent = items.some((i) => i.sent);
  const to = otherLoc(p.loc);
  return (
    <Modal title={'Ingreso del ' + fdate(p.date) + ' · ' + p.providerName} onClose={onClose} wide>
      <div className="ds-row" style={{ gap: 6 }}><span className={'ds-pill p-' + p.loc}>{LOCS[p.loc]}</span><span className={'ds-pill ' + st[1]}>{st[0]}</span></div>
      <div className="ds-tbl"><table>
        <thead><tr><th>Producto</th><th className="r">Cant.</th><th className="r">Costo</th><th className="r">Antes</th><th className="r">Margen</th><th className="r">Precio</th>{anySent && <th className="r">A {LOCS[to]}</th>}</tr></thead>
        <tbody>{items.map((i) => <tr key={i.id}><td>{i.name}</td><td className="r num">{i.qty}</td><td className="r num">{i.unitCost > 0 ? money(i.unitCost) : '—'}</td><td className={'r num ' + (i.previousCost && i.unitCost > i.previousCost ? 'down' : 'muted')}>{i.previousCost ? money(i.previousCost) : '—'}</td><td className="r num">{i.margin ? i.margin + '%' : '—'}</td><td className="r num">{money(i.finalSalePrice)}</td>{anySent && <td className="r num">{i.sent || '—'}</td>}</tr>)}</tbody>
      </table></div>
      {anySent && <div className="small muted">De este ingreso pasaron {items.reduce((t, i) => t + (i.sent || 0), 0)} unidades a {LOCS[to]}. Si anulás el ingreso, se descuentan de las dos sucursales.</div>}
      {p.status !== 'CANCELLED' && items.some((i) => i.qty - (i.sent || 0) > 0) && <SendUnits purchaseId={p.id} from={p.loc} items={items} />}
      {p.manualTotal && <div className="small muted">El total se tomó de la factura, cargado a mano{typeof p.itemsTotal === 'number' && p.itemsTotal > 0 ? '. Suma de los productos: ' + money(p.itemsTotal) : ''}{items.some((i) => !(i.unitCost > 0)) ? '. Este ingreso se cargó sin costos por producto' : ''}.</div>}
      <div className="ds-cmp"><span>Total</span><b className="num">{money(p.total)}</b><span>Pagado</span><b className="num">{money(p.paidAmount)}</b></div>
      {pays.length > 0 && <div className="small muted">Pagos: {pays.map((x) => money(x.amount) + ' desde ' + FUND_LABEL[x.fund] + (x.status === 'CANCELLED' ? ' (anulado, la plata volvió)' : '')).join(' · ')}</div>}
      {p.status !== 'CANCELLED' && (
        <details>
          <summary>Anular este ingreso</summary>
          <div className="ds-col" style={{ marginTop: 8 }}>
            <label className="ds-field"><span>Motivo</span><input id="cp-reason" type="text" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ej: se cargó dos veces" /></label>
            <div className="small muted">Se descuenta del stock de {LOCS[p.loc]} lo que entró{activePays.length ? ' y se anulan los pagos: ' + money(activePays.reduce((t, x) => t + x.amount, 0)) + ' vuelven a ' + [...new Set(activePays.map((x) => FUND_LABEL[x.fund]))].join(' y ') : ''}. Los precios y costos de los productos no se cambian.</div>
            <button className="ds-btn danger" style={{ alignSelf: 'flex-start' }} disabled={busy}
              onClick={() => run(() => cancelPurchase(p.id, reason), (r) => 'Ingreso anulado. Se descontó el stock' + (r.returned ? ' y volvieron ' + money(r.returned) + ' a la caja.' : '.')).then((r) => { if (r) onClose(); })}>Anular ingreso</button>
          </div>
        </details>
      )}
    </Modal>
  );
};
