import { found, identifier, requireRule, text } from "../domain/shared.js";
import type { Stamp } from "../domain/shared.js";
import type { State } from "../persistence/state.js";
import type { Mutation } from "../persistence/database.js";
import { cancelOrder, completeOrder, openOrder, orderAt } from "../intake/orders.js";
import type { RequestInput } from "../intake/orders.js";
import { publishPrices } from "../offer/catalog.js";
import type { PriceInput } from "../offer/catalog.js";
import { acceptedQuote, confirmQuote, declineQuote, issueQuote } from "../offer/quotes.js";
import type { Selection } from "../offer/quotes.js";
import { beginVisit, cancelVisit, finishVisit, moveVisit, registerShift, scheduleVisit } from "../dispatch/calendar.js";
import type { Shift, Window } from "../dispatch/calendar.js";
import { blockBatch, consumeParts, ensureBatchUsable, holdParts, postMovement, rebatchHold, releaseParts } from "../dispatch/materials.js";
import { closeSwapForQuote, closeSwapForVisit, confirmSwap, proposeSwap } from "../dispatch/swap.js";
import { recordEvidence } from "../field/evidence.js";
import type { EvidenceInput } from "../field/evidence.js";
import { acceptCompletion, confirmable, disputeCompletion, logWork, sendCompletion } from "../field/work.js";
import type { WorkInput } from "../field/work.js";
import { issueInvoice, settlePayment, settleRefund } from "../settlement/invoice.js";
import type { Payment } from "../settlement/invoice.js";
import { addClaimNote, assessClaim, openClaim, resolveClaim, withheldTotal } from "../aftercare/claims.js";
import type { ClaimInput } from "../aftercare/claims.js";

interface OrderKey { order: string }
interface VisitKey { visit: string }
interface ClaimKey { claim: string }
interface InvoiceKey { invoice: string }
interface Why { reason: string }
interface Digest { digest: string }

export interface ActionInputs {
  "price.publish": { id: string; effectiveAt: number; entries: PriceInput[] };
  "order.open": RequestInput;
  "order.cancel": OrderKey & Why;
  "quote.issue": OrderKey & { id: string; validUntil: number; selections: Selection[] };
  "quote.confirm": OrderKey & Digest & { quote: string };
  "quote.decline": OrderKey & Why & { quote: string };
  "shift.register": Shift;
  "stock.adjust": { area: string; code: string; batch: string; amount: number; reason: string };
  "batch.block": { batch: string } & Why;
  "swap.batch": VisitKey & { line: string; batch: string };
  "swap.propose": VisitKey & { line: string; code: string; quote: string; validUntil: number };
  "swap.confirm": VisitKey & { quote: string } & Digest;
  "visit.schedule": OrderKey & Window & { id: string; shift: string };
  "visit.move": VisitKey & Window & { shift: string };
  "visit.cancel": VisitKey & Why;
  "visit.begin": VisitKey;
  "evidence.record": VisitKey & EvidenceInput;
  "work.log": VisitKey & WorkInput;
  "work.send": VisitKey;
  "work.object": VisitKey & Digest & Why;
  "work.confirm": VisitKey & Digest;
  "payment.record": InvoiceKey & { id: string; cents: number; channel: Payment["channel"] };
  "refund.record": InvoiceKey & { id: string; cents: number };
  "claim.open": OrderKey & ClaimInput;
  "claim.note": ClaimKey & { note: string; sha256?: string };
  "claim.assess": ClaimKey & { remedy: "none" | "refund" | "revisit"; cents: number; note: string };
  "claim.resolve": ClaimKey & { note: string };
}

type Handlers = {
  [K in keyof ActionInputs]: (s: State, x: ActionInputs[K], at: Stamp) => Mutation<unknown>;
};

function visitContext(state: State, visitId: string) {
  const visit = found(state.calendar.visits[identifier(visitId, "预约号")], "预约");
  const order = orderAt(state.orders, visit.orderId);
  const quote = found(state.quotes[visit.quoteId], "确认报价");
  return { order, visit, quote };
}

function claimContext(state: State, id: string) {
  const claim = found(state.claims[identifier(id, "售后单号")], "售后");
  const order = orderAt(state.orders, claim.orderId);
  const invoice = found(state.invoices[claim.invoiceId], "账单");
  return { claim, order, invoice };
}

function result<T>(subject: string, value: T) {
  return { subject, value };
}

export const handlers: Handlers = {
  "price.publish"(s, x, stamp) {
    return result(x.id, publishPrices(s.catalog, x.id, x.effectiveAt, x.entries, stamp));
  },
  "order.open"(s, x, stamp) {
    return result(x.id, openOrder(s.orders, x, stamp));
  },
  "order.cancel"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    cancelOrder(order, x.reason, stamp);
    return result(order.id, order);
  },
  "quote.issue"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    return result(order.id, issueQuote(s.quotes, s.catalog, order, x.id, x.validUntil, x.selections, stamp));
  },
  "quote.confirm"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    return result(order.id, confirmQuote(found(s.quotes[identifier(x.quote)], "报价"), order, x.digest, stamp));
  },
  "quote.decline"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    const quote = declineQuote(found(s.quotes[identifier(x.quote)], "报价"), order, x.reason, stamp);
    closeSwapForQuote(s.warehouse, quote.id, stamp);
    return result(order.id, quote);
  },
  "shift.register"(s, x, stamp) {
    return result(x.id, registerShift(s.calendar, x, stamp));
  },
  "stock.adjust"(s, x, stamp) {
    return result(x.area, postMovement(s.warehouse, x.area, x.code, x.batch, x.amount, x.reason, stamp));
  },
  "batch.block"(s, x, stamp) {
    const batch = blockBatch(s.warehouse, x.batch, x.reason, stamp);
    return result(batch.id, batch);
  },
  "swap.batch"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    return result(order.id, rebatchHold(s.warehouse, visit, quote, x.line, x.batch, stamp));
  },
  "swap.propose"(s, x, stamp) {
    const { order, visit } = visitContext(s, x.visit);
    return result(order.id,
      proposeSwap(s.quotes, s.catalog, s.warehouse, order, visit, x.line, x.code, x.quote, x.validUntil, stamp));
  },
  "swap.confirm"(s, x, stamp) {
    const { order, visit } = visitContext(s, x.visit);
    return result(order.id, confirmSwap(s.warehouse, s.quotes, order, visit, x.quote, x.digest, stamp));
  },
  "visit.schedule"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    const quote = acceptedQuote(s.quotes, order);
    const visit = scheduleVisit(s.calendar, order, quote, x.id, x.shift, x, stamp);
    holdParts(s.warehouse, order.location.area, visit, quote, stamp);
    return result(order.id, visit);
  },
  "visit.move"(s, x, stamp) {
    const { order, quote, visit } = visitContext(s, x.visit);
    return result(order.id, moveVisit(s.calendar, order, quote, visit, x.shift, x, stamp));
  },
  "visit.cancel"(s, x, stamp) {
    const { order, visit } = visitContext(s, x.visit);
    cancelVisit(order, visit, text(x.reason, "取消原因"), stamp);
    releaseParts(s.warehouse, visit, stamp);
    closeSwapForVisit(s.warehouse, visit.id, stamp);
    return result(order.id, visit);
  },
  "visit.begin"(s, x, stamp) {
    const { order, visit } = visitContext(s, x.visit);
    return result(order.id, beginVisit(visit, stamp));
  },
  "evidence.record"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    return result(order.id, recordEvidence(s.evidence, visit, quote, x, stamp));
  },
  "work.log"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    const line = quote.lines.find(item => item.id === x.lineId);
    if (line?.price.kind === "part" && x.quantity > 0) {
      ensureBatchUsable(s.warehouse, visit.id, line.price.code);
    }
    return result(order.id, logWork(s.field, s.evidence, visit, quote, x, stamp));
  },
  "work.send"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    return result(order.id, sendCompletion(s.field, visit, quote, stamp));
  },
  "work.object"(s, x, stamp) {
    const { order, visit } = visitContext(s, x.visit);
    return result(order.id, disputeCompletion(s.field, order, visit, x.digest, x.reason, stamp));
  },
  "work.confirm"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    const completion = confirmable(s.field, order, visit, x.digest, stamp);
    acceptCompletion(completion, stamp);
    const invoice = issueInvoice(s.invoices, order, quote, completion, stamp);
    const used = new Map<string, number>();
    for (const line of quote.lines.filter(item => item.price.kind === "part")) {
      const actual = found(completion.lines.find(item => item.lineId === line.id), "材料施工记录");
      used.set(line.price.code, actual.quantity);
    }
    finishVisit(visit, stamp);
    consumeParts(s.warehouse, visit, used, stamp);
    completeOrder(order, invoice.id, stamp);
    closeSwapForVisit(s.warehouse, visit.id, stamp);
    return result(order.id, invoice);
  },
  "payment.record"(s, x, stamp) {
    const invoice = found(s.invoices[identifier(x.invoice)], "账单");
    const withheld = withheldTotal(s.claims, invoice);
    return result(invoice.orderId, settlePayment(s.invoices, invoice, x.id, x.cents, x.channel, withheld, stamp));
  },
  "refund.record"(s, x, stamp) {
    const invoice = found(s.invoices[identifier(x.invoice)], "账单");
    return result(invoice.orderId, settleRefund(s.invoices, invoice, x.id, x.cents, stamp));
  },
  "claim.open"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    requireRule(order.invoice, "CLAIM_ORDER", "工单尚未出账");
    const invoice = found(s.invoices[order.invoice], "账单");
    return result(order.id, openClaim(s.claims, order, invoice, x, stamp));
  },
  "claim.note"(s, x, stamp) {
    const { order, claim } = claimContext(s, x.claim);
    return result(order.id, addClaimNote(claim, order, x.note, x.sha256, stamp));
  },
  "claim.assess"(s, x, stamp) {
    const { order, invoice, claim } = claimContext(s, x.claim);
    return result(order.id, assessClaim(claim, invoice, x.remedy, x.cents, x.note, stamp));
  },
  "claim.resolve"(s, x, stamp) {
    const { order, invoice, claim } = claimContext(s, x.claim);
    return result(order.id, resolveClaim(claim, invoice, x.note, stamp));
  },
};
