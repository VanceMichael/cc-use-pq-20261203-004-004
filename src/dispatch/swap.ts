import { found, identifier, requireRule } from "../domain/shared.js";
import type { Stamp } from "../domain/shared.js";
import { authorizeCustomer, ensureOpen, replaceAcceptedQuote } from "../intake/orders.js";
import type { Order } from "../intake/orders.js";
import { currentPrices } from "../offer/catalog.js";
import type { Catalog } from "../offer/catalog.js";
import { acceptedQuote, reissueQuote } from "../offer/quotes.js";
import type { QuoteBook } from "../offer/quotes.js";
import type { Visit } from "./calendar.js";
import { allocateBatch } from "./materials.js";
import type { MaterialSwap, Warehouse } from "./materials.js";

const MINUTE = 60_000;

function liveVisit(order: Order, visit: Visit): void {
  requireRule(visit.orderId === order.id && order.liveVisit === visit.id,
    "VISIT_ORDER", "预约与工单不一致", 400);
  requireRule(visit.status === "scheduled" || visit.status === "onsite",
    "VISIT_STAGE", "只有尚未完工的预约可以换料");
}

export function pendingSwap(stock: Warehouse, visitId: string): MaterialSwap | undefined {
  return Object.values(stock.swaps).find(swap => swap.visitId === visitId && swap.state === "pending");
}

export function proposeSwap(
  book: QuoteBook,
  catalog: Catalog,
  stock: Warehouse,
  order: Order,
  visit: Visit,
  lineValue: string,
  codeValue: string,
  quoteValue: string,
  validUntil: number,
  stamp: Stamp,
): MaterialSwap {
  liveVisit(order, visit);
  const quote = acceptedQuote(book, order);
  requireRule(visit.quoteId === quote.id, "SWAP_TERMS", "预约报价与工单承诺不一致");
  const lineId = identifier(lineValue, "报价明细");
  const line = found(quote.lines.find(item => item.id === lineId), "报价明细");
  requireRule(line.price.kind === "part", "SWAP_LINE", "只有材料明细可以换料", 400);
  const code = identifier(codeValue, "替代材料编号");
  requireRule(code !== line.price.code, "SWAP_SAME", "同型号换料请直接更换预留批次", 400);
  const sheet = currentPrices(catalog, stamp.at);
  const substitute = found(sheet.prices[code], "价目");
  requireRule(substitute.kind === "part", "SWAP_KIND", "替代项目必须是材料", 400);
  const prior = pendingSwap(stock, visit.id);
  if (prior) {
    prior.state = "superseded";
    prior.decided = stamp;
  }
  const selections = quote.lines.map(item => ({
    code: item.id === line.id ? code : item.price.code,
    quantity: item.quantity,
    scope: item.scope,
  }));
  const next = reissueQuote(book, catalog, order, quoteValue, validUntil, selections, stamp);
  requireRule(visit.end - visit.start >= next.durationMinutes * MINUTE,
    "WINDOW_DURATION", "替代后工时超出原预约时段");
  const swap: MaterialSwap = {
    id: next.id, visitId: visit.id, orderId: order.id, lineId: line.id,
    fromCode: line.price.code, toCode: code, quoteId: next.id,
    state: "pending", proposed: stamp,
  };
  stock.swaps[swap.id] = swap;
  return swap;
}

export function confirmSwap(
  stock: Warehouse,
  book: QuoteBook,
  order: Order,
  visit: Visit,
  quoteValue: string,
  digest: string,
  stamp: Stamp,
): MaterialSwap {
  authorizeCustomer(order, stamp.by);
  ensureOpen(order);
  liveVisit(order, visit);
  const swap = found(pendingSwap(stock, visit.id), "待确认的换料");
  requireRule(swap.quoteId === identifier(quoteValue, "报价号"), "SWAP_QUOTE", "确认的不是当前换料报价", 400);
  const quote = found(book[swap.quoteId], "换料报价");
  requireRule(quote.orderId === order.id && !quote.accepted && !quote.declined && quote.supersededAt === undefined,
    "QUOTE_STALE", "该报价已经处理或已被替换");
  requireRule(stamp.at < quote.validUntil, "QUOTE_EXPIRED", "报价已过期");
  requireRule(digest === quote.digest, "QUOTE_DIGEST", "确认的报价摘要与已展示报价不一致");
  const hold = found(stock.holds[visit.id], "预约库存预留");
  requireRule(hold.state === "held", "HOLD_STATE", "预留库存已关闭");
  const parts = quote.lines.filter(item => item.price.kind === "part");
  const removed = hold.items.filter(item => !parts.some(line => line.price.code === item.code));
  const added = parts.filter(line => !hold.items.some(item => item.code === line.price.code));
  requireRule(removed.length === 1 && added.length === 1, "SWAP_TERMS", "换料明细与库存预留不一致", 500);
  const target = added[0]!;
  const batch = allocateBatch(stock, hold.area, target.price.code, target.quantity);
  requireRule(batch, "STOCK_SHORT", "替代材料合格库存不足：" + target.price.code);
  hold.items = [...hold.items.filter(item => item !== removed[0]!),
    { code: target.price.code, quantity: target.quantity, batch: batch.id }];
  hold.quoteId = quote.id;
  const previous = order.acceptedQuote ? book[order.acceptedQuote] : undefined;
  if (previous && previous.id !== quote.id && !previous.declined) {
    previous.supersededAt = stamp.at;
  }
  replaceAcceptedQuote(order, quote.id);
  quote.accepted = stamp;
  visit.quoteId = quote.id;
  swap.state = "confirmed";
  swap.decided = stamp;
  swap.batch = batch.id;
  return swap;
}

export function closeSwapForQuote(stock: Warehouse, quoteId: string, stamp: Stamp): void {
  const swap = Object.values(stock.swaps).find(item => item.quoteId === quoteId && item.state === "pending");
  if (swap) {
    swap.state = "declined";
    swap.decided = stamp;
  }
}

export function closeSwapForVisit(stock: Warehouse, visitId: string, stamp: Stamp): void {
  const swap = pendingSwap(stock, visitId);
  if (swap) {
    swap.state = "superseded";
    swap.decided = stamp;
  }
}
