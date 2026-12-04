import { found, identifier, integer, requireRule, role, text, total } from "../domain/shared.js";
import type { Stamp } from "../domain/shared.js";
import type { Quote } from "../offer/quotes.js";
import type { Visit } from "./calendar.js";

export interface InventoryItem {
  area: string;
  code: string;
  onHand: number;
}
export interface Batch {
  id: string;
  area: string;
  code: string;
  stocked: number;
  note: string;
  received: Stamp;
  blocked?: { stamp: Stamp; reason: string };
}
export interface HoldItem {
  code: string;
  quantity: number;
  batch: string;
  used?: number;
}
export interface StockHold {
  visitId: string;
  quoteId: string;
  area: string;
  items: HoldItem[];
  state: "held" | "released" | "consumed";
  opened: Stamp;
  closed?: Stamp;
}
export interface MaterialSwap {
  id: string;
  visitId: string;
  orderId: string;
  lineId: string;
  fromCode: string;
  toCode: string;
  quoteId: string;
  state: "pending" | "confirmed" | "declined" | "superseded";
  proposed: Stamp;
  decided?: Stamp;
  batch?: string;
}
export interface Movement {
  area: string;
  code: string;
  batch: string;
  amount: number;
  after: number;
  reason: string;
  stamp: Stamp;
}
export interface Warehouse {
  counts: Record<string, InventoryItem>;
  batches: Record<string, Batch>;
  holds: Record<string, StockHold>;
  swaps: Record<string, MaterialSwap>;
  movements: Movement[];
}
function key(area: string, code: string): string {
  return area + ":" + code;
}

export function batchUsage(stock: Warehouse, batchId: string): { held: number; consumed: number } {
  let held = 0;
  let consumed = 0;
  for (const hold of Object.values(stock.holds)) {
    for (const item of hold.items) {
      if (item.batch !== batchId) {
        continue;
      }
      if (hold.state === "held") {
        held += item.quantity;
      }
      if (hold.state === "consumed") {
        consumed += item.used ?? 0;
      }
    }
  }
  return { held, consumed };
}

export function batchRemaining(stock: Warehouse, batch: Batch): number {
  return batch.stocked - batchUsage(stock, batch.id).consumed;
}

export function batchAvailable(stock: Warehouse, batch: Batch): number {
  const usage = batchUsage(stock, batch.id);
  return batch.stocked - usage.consumed - usage.held;
}

export function allocateBatch(stock: Warehouse, area: string, code: string, quantity: number): Batch | undefined {
  const candidates = Object.values(stock.batches)
    .filter(batch => batch.area === area && batch.code === code && !batch.blocked)
    .filter(batch => batchAvailable(stock, batch) >= quantity);
  candidates.sort((a, b) => a.received.at - b.received.at || a.id.localeCompare(b.id));
  return candidates[0];
}

export function stockBalance(stock: Warehouse, area: string, code: string) {
  const onHand = stock.counts[key(area, code)]?.onHand ?? 0;
  const heldQuantities: number[] = [];
  const blockedHeldQuantities: number[] = [];
  for (const hold of Object.values(stock.holds)) {
    if (hold.area !== area || hold.state !== "held") {
      continue;
    }
    for (const item of hold.items) {
      if (item.code !== code) {
        continue;
      }
      heldQuantities.push(item.quantity);
      if (stock.batches[item.batch]?.blocked) {
        blockedHeldQuantities.push(item.quantity);
      }
    }
  }
  const held = total(heldQuantities, "已预留库存");
  const blockedHeld = total(blockedHeldQuantities, "已预留库存");
  const blocked = total(
    Object.values(stock.batches)
      .filter(batch => batch.area === area && batch.code === code && batch.blocked)
      .map(batch => batchRemaining(stock, batch)),
    "停用批次库存",
  );
  return { area, code, onHand, held, blocked, available: onHand - held - blocked + blockedHeld };
}

export function postMovement(
  stock: Warehouse, areaValue: string, codeValue: string, batchValue: string,
  amount: number, why: string, stamp: Stamp,
): Movement {
  role(stamp.by, "desk");
  const area = identifier(areaValue, "仓库区域");
  const code = identifier(codeValue, "材料编号");
  const batchId = identifier(batchValue, "批次号");
  integer(amount, "库存变化数量", -1_000_000, 1_000_000);
  requireRule(amount !== 0, "STOCK_ZERO", "库存变化不能为零", 400);
  const reason = text(why, "库存调整原因");
  const balance = stockBalance(stock, area, code);
  const after = balance.onHand + amount;
  requireRule(after >= balance.held, "STOCK_RESERVED", "库存调整会侵占已预约用料");
  if (amount > 0) {
    const existing = stock.batches[batchId];
    if (existing) {
      requireRule(existing.area === area && existing.code === code,
        "BATCH_SCOPE", "批次已属于其他区域或材料", 400);
      requireRule(!existing.blocked, "BATCH_BLOCKED", "停用批次不能补充入库");
      existing.stocked = total([existing.stocked, amount], "批次库存");
    } else {
      stock.batches[batchId] = { id: batchId, area, code, stocked: amount, note: reason, received: stamp };
    }
  } else {
    const batch = found(stock.batches[batchId], "材料批次");
    requireRule(batch.area === area && batch.code === code, "BATCH_SCOPE", "批次不属于该材料", 400);
    const usage = batchUsage(stock, batchId);
    requireRule(batch.stocked - usage.consumed + amount >= usage.held,
      "STOCK_RESERVED", "库存调整会侵占已预约用料");
    batch.stocked += amount;
  }
  const movement = { area, code, batch: batchId, amount, after, reason, stamp };
  stock.counts[key(area, code)] = { area, code, onHand: after };
  stock.movements.push(movement);
  return movement;
}

export function blockBatch(stock: Warehouse, batchValue: string, why: string, stamp: Stamp): Batch {
  role(stamp.by, "desk");
  const batch = found(stock.batches[identifier(batchValue, "批次号")], "材料批次");
  requireRule(!batch.blocked, "BATCH_BLOCKED", "该批次已处于停用状态");
  batch.blocked = { stamp, reason: text(why, "停用原因") };
  return batch;
}

export function holdParts(stock: Warehouse, area: string, visit: Visit, quote: Quote, stamp: Stamp): StockHold {
  requireRule(!stock.holds[visit.id], "HOLD_EXISTS", "预约已有库存预留");
  requireRule(quote.id === visit.quoteId, "HOLD_QUOTE", "库存计划与预约报价不符");
  const items: HoldItem[] = quote.lines
    .filter(line => line.price.kind === "part")
    .map(line => {
      const batch = allocateBatch(stock, area, line.price.code, line.quantity);
      requireRule(batch, "STOCK_SHORT", "区域库存不足：" + line.price.code);
      return { code: line.price.code, quantity: line.quantity, batch: batch.id };
    });
  const hold: StockHold = {
    visitId: visit.id, quoteId: quote.id, area, items, state: "held", opened: stamp,
  };
  stock.holds[visit.id] = hold;
  return hold;
}

export function releaseParts(stock: Warehouse, visit: Visit, stamp: Stamp): StockHold {
  const hold = found(stock.holds[visit.id], "预约库存预留");
  requireRule(hold.state === "held", "HOLD_STATE", "预留库存已关闭");
  hold.state = "released";
  hold.closed = stamp;
  return hold;
}

export function rebatchHold(
  stock: Warehouse, visit: Visit, quote: Quote, lineValue: string, batchValue: string, stamp: Stamp,
): StockHold {
  role(stamp.by, "desk");
  requireRule(visit.status === "scheduled" || visit.status === "onsite",
    "VISIT_STAGE", "只有尚未完工的预约可以更换批次");
  requireRule(visit.quoteId === quote.id, "HOLD_QUOTE", "预约与报价不一致", 400);
  const hold = found(stock.holds[visit.id], "预约库存预留");
  requireRule(hold.state === "held", "HOLD_STATE", "预留库存已关闭");
  const lineId = identifier(lineValue, "报价明细");
  const line = found(quote.lines.find(item => item.id === lineId), "报价明细");
  requireRule(line.price.kind === "part", "SWAP_LINE", "只有材料明细可以更换批次", 400);
  const item = found(hold.items.find(entry => entry.code === line.price.code), "预留明细");
  const batch = found(stock.batches[identifier(batchValue, "批次号")], "材料批次");
  requireRule(batch.area === hold.area, "BATCH_AREA", "批次不属于该预留区域", 400);
  requireRule(batch.code === item.code, "BATCH_MODEL", "批次型号与预留不符，应改用换型号确认流程", 400);
  requireRule(batch.id !== item.batch, "BATCH_SAME", "该预留已在指定批次上", 400);
  requireRule(!batch.blocked, "BATCH_BLOCKED", "停用批次不能作为替代");
  requireRule(batchAvailable(stock, batch) >= item.quantity, "STOCK_SHORT", "替代批次合格库存不足：" + item.code);
  item.batch = batch.id;
  return hold;
}

export function ensureBatchUsable(stock: Warehouse, visitId: string, code: string): void {
  const item = stock.holds[visitId]?.items.find(entry => entry.code === code);
  const batch = item ? stock.batches[item.batch] : undefined;
  requireRule(!batch?.blocked, "BATCH_BLOCKED", "材料批次已停用，不能登记安装：" + code);
}

export function blockedHoldBatches(stock: Warehouse, visitId: string): string[] {
  const hold = stock.holds[visitId];
  if (!hold || hold.state !== "held") {
    return [];
  }
  return [...new Set(hold.items.filter(item => stock.batches[item.batch]?.blocked).map(item => item.batch))];
}

export function consumeParts(
  stock: Warehouse, visit: Visit, quantities: ReadonlyMap<string, number>, stamp: Stamp,
): StockHold {
  const hold = found(stock.holds[visit.id], "预约库存预留");
  requireRule(hold.state === "held", "HOLD_STATE", "预留库存已关闭");
  for (const code of quantities.keys()) {
    requireRule(hold.items.some(item => item.code === code), "HOLD_LINE", "记录使用了报价外材料");
  }
  for (const item of hold.items) {
    const used = integer(quantities.get(item.code) ?? 0, "实用数量", 0, item.quantity);
    item.used = used;
    if (!used) {
      continue;
    }
    const batch = found(stock.batches[item.batch], "材料批次");
    requireRule(!batch.blocked, "BATCH_BLOCKED", "材料批次已停用，不能登记安装：" + item.code);
    requireRule(batchRemaining(stock, batch) >= used, "STOCK_RECONCILE", "批次库存账与预留不一致");
    const entry = found(stock.counts[key(hold.area, item.code)], "材料库存");
    requireRule(entry.onHand >= used, "STOCK_RECONCILE", "库存账与预留不一致");
    entry.onHand -= used;
    stock.movements.push({
      area: hold.area, code: item.code, batch: item.batch,
      amount: -used, after: entry.onHand, reason: visit.id, stamp,
    });
  }
  hold.state = "consumed";
  hold.closed = stamp;
  return hold;
}
