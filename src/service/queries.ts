import { found, identifier, interval, requireRule, role, total } from "../domain/shared.js";
import type { Actor, Stamp } from "../domain/shared.js";
import { orderAt } from "../intake/orders.js";
import type { Order } from "../intake/orders.js";
import { acceptedQuote, quoteHistory } from "../offer/quotes.js";
import { currentPrices, categoryPrices } from "../offer/catalog.js";
import { offerWindows } from "../dispatch/calendar.js";
import type { Window } from "../dispatch/calendar.js";
import { batchRemaining, batchUsage, stockBalance } from "../dispatch/materials.js";
import { evidenceForVisit } from "../field/evidence.js";
import { invoiceBalance } from "../settlement/invoice.js";
import { claimsForOrder, withheldTotal } from "../aftercare/claims.js";
import type { Ledger } from "../persistence/database.js";
import type { State } from "../persistence/state.js";

function readAllowed(state: State, order: Order, actor: Actor): void {
  if (actor.role === "customer") {
    requireRule(actor.id === order.customer, "OWNER", "不能读取其他客户工单", 403);
  }
  if (actor.role === "technician") {
    const visit = order.liveVisit ? state.calendar.visits[order.liveVisit] : undefined;
    requireRule(visit?.employee === actor.id, "ASSIGNMENT", "当前技师未获派该工单", 403);
  }
}

export function orderDetail(ledger: Ledger, id: string, actor: Actor) {
  const { revision, value: state } = ledger.read();
  const order = orderAt(state.orders, id);
  readAllowed(state, order, actor);
  const visits = Object.values(state.calendar.visits).filter(item => item.orderId === order.id)
    .sort((a, b) => a.scheduled.at - b.scheduled.at || a.id.localeCompare(b.id));
  if (actor.role === "technician") {
    const visit = found(visits.find(item => item.id === order.liveVisit), "当前预约");
    const quote = found(state.quotes[visit.quoteId], "当前报价");
    return {
      revision, order: { id: order.id, location: order.location, issue: order.issue, asset: order.asset },
      visits: [visit], workScope: quote.lines.map(item => ({ id: item.id, scope: item.scope, units: item.quantity })),
      evidence: evidenceForVisit(state.evidence, visit.id), records: state.field.actual[visit.id] ?? {},
    };
  }
  const invoice = order.invoice ? state.invoices[order.invoice] : undefined;
  const withheld = invoice ? withheldTotal(state.claims, invoice) : undefined;
  return {
    revision, order, quotes: quoteHistory(state.quotes, order.id), visits,
    fulfillment: visits.map(visit => ({
      visitId: visit.id, evidence: evidenceForVisit(state.evidence, visit.id),
      confirmations: state.field.completion[visit.id] ?? [],
    })),
    invoice, balance: invoice ? invoiceBalance(invoice, withheld) : undefined,
    claims: claimsForOrder(state.claims, order.id),
  };
}

export function publicPrices(ledger: Ledger, category: string) {
  const { revision, at, value: { catalog } } = ledger.read();
  const sheet = currentPrices(catalog, Math.max(at, ledger.now()));
  return { revision, sheet: sheet.id, effectiveAt: sheet.effectiveAt, prices: categoryPrices(sheet, identifier(category)) };
}

export function offeredVisits(ledger: Ledger, id: string, horizon: Window, actor: Actor) {
  role(actor, "desk", "customer");
  const { revision, at, value: state } = ledger.read();
  const order = orderAt(state.orders, id);
  readAllowed(state, order, actor);
  requireRule(order.outcome === "open" && !order.liveVisit, "VISIT_STAGE", "该工单暂不可预约");
  const quote = acceptedQuote(state.quotes, order);
  const materialReady = quote.lines.filter(line => line.price.kind === "part").every(line =>
    stockBalance(state.warehouse, order.location.area, line.price.code).available >= line.quantity);
  return {
    revision, quoteId: quote.id, materialReady,
    windows: materialReady ? offerWindows(state.calendar, order, quote, horizon, Math.max(at, ledger.now())) : [],
  };
}

export function orderJournal(ledger: Ledger, id: string, after: number, limit: number, actor: Actor) {
  role(actor, "desk", "reviewer", "finance", "customer");
  const { value: state } = ledger.read();
  const order = orderAt(state.orders, id);
  readAllowed(state, order, actor);
  return ledger.history(after, limit, order.id);
}

export function warehouseView(ledger: Ledger, area: string, code: string, actor: Actor) {
  role(actor, "desk");
  const { value: { warehouse }, revision } = ledger.read();
  identifier(area, "仓库区域");
  identifier(code, "材料编号");
  return {
    revision, ...stockBalance(warehouse, area, code),
    movements: warehouse.movements.filter(item => item.area === area && item.code === code),
    batches: Object.values(warehouse.batches)
      .filter(batch => batch.area === area && batch.code === code)
      .map(batch => {
        const usage = batchUsage(warehouse, batch.id);
        return {
          id: batch.id, note: batch.note, received: batch.received, blocked: batch.blocked ?? null,
          stocked: batch.stocked, consumed: usage.consumed, held: usage.held,
          available: batch.stocked - usage.consumed - usage.held,
        };
      })
      .sort((a, b) => a.received.at - b.received.at || a.id.localeCompare(b.id)),
    reservations: Object.values(warehouse.holds)
      .filter(hold => hold.area === area && hold.items.some(item => item.code === code))
      .map(hold => ({
        visit: hold.visitId, state: hold.state, opened: hold.opened, closed: hold.closed,
        items: hold.items.filter(item => item.code === code),
      })),
  };
}

export function batchImpact(ledger: Ledger, id: string, actor: Actor) {
  role(actor, "desk", "reviewer");
  const { revision, value: state } = ledger.read();
  const batch = found(state.warehouse.batches[identifier(id, "批次号")], "材料批次");
  const usage = batchUsage(state.warehouse, batch.id);
  const reserved: Array<{
    visit: string; order: string; status: string; employee: string;
    start: number; end: number; items: Array<{ code: string; quantity: number }>;
    pendingSwap: string | null;
  }> = [];
  const installed: Array<{
    visit: string; order: string; invoice: string | null;
    items: Array<{ code: string; used: number }>;
    signed: Stamp | null; finished: Stamp | null;
  }> = [];
  for (const hold of Object.values(state.warehouse.holds)) {
    const items = hold.items.filter(item => item.batch === batch.id);
    if (!items.length) {
      continue;
    }
    const visit = state.calendar.visits[hold.visitId];
    if (!visit) {
      continue;
    }
    if (hold.state === "held") {
      const swap = Object.values(state.warehouse.swaps)
        .find(item => item.visitId === hold.visitId && item.state === "pending");
      reserved.push({
        visit: visit.id, order: visit.orderId, status: visit.status, employee: visit.employee,
        start: visit.start, end: visit.end,
        items: items.map(item => ({ code: item.code, quantity: item.quantity })),
        pendingSwap: swap?.quoteId ?? null,
      });
    }
    if (hold.state === "consumed") {
      const used = items.filter(item => (item.used ?? 0) > 0);
      if (!used.length) {
        continue;
      }
      const confirmations = state.field.completion[visit.id] ?? [];
      installed.push({
        visit: visit.id, order: visit.orderId,
        invoice: state.orders[visit.orderId]?.invoice ?? null,
        items: used.map(item => ({ code: item.code, used: item.used ?? 0 })),
        signed: confirmations.find(item => item.accepted)?.accepted ?? null,
        finished: visit.finished ?? null,
      });
    }
  }
  reserved.sort((a, b) => a.start - b.start || a.visit.localeCompare(b.visit));
  installed.sort((a, b) => (a.signed?.at ?? 0) - (b.signed?.at ?? 0) || a.visit.localeCompare(b.visit));
  return {
    revision,
    batch: {
      ...batch,
      remaining: batchRemaining(state.warehouse, batch),
      held: usage.held,
      consumed: usage.consumed,
      available: batch.stocked - usage.consumed - usage.held,
    },
    reserved,
    installed,
  };
}

export function cashStatement(ledger: Ledger, start: number, end: number, actor: Actor) {
  role(actor, "finance", "reviewer");
  interval(start, end);
  const { revision, value: { invoices } } = ledger.read();
  const inside = (time: number) => start <= time && time < end;
  const rows = Object.values(invoices).flatMap(invoice => {
    const billed = inside(invoice.billed.at) ? invoice.originalCents : 0;
    const paid = total(invoice.payments.filter(x => inside(x.stamp.at)).map(x => x.cents));
    const refunded = total(invoice.refunds.filter(x => inside(x.stamp.at)).map(x => x.cents));
    const credits = total(invoice.credits.filter(x => inside(x.stamp.at)).map(x => x.cents));
    if (!inside(invoice.billed.at) && !paid && !refunded && !credits) {
      return [];
    }
    return [{ invoice: invoice.id, billed, paid, refunded, credits, cash: paid - refunded }];
  });
  rows.sort((a, b) => a.invoice.localeCompare(b.invoice));
  return {
    revision, start, end, rows,
    totals: {
      billed: total(rows.map(x => x.billed)),
      paid: total(rows.map(x => x.paid)),
      refunded: total(rows.map(x => x.refunded)),
      credits: total(rows.map(x => x.credits)),
      cash: total(rows.map(x => x.cash)),
    },
  };
}
