import { request } from "node:http";
import { once } from "node:events";
import { strict as assert } from "node:assert";
import type { AddressInfo } from "node:net";
import { Ledger } from "./persistence/database.js";
import { repairServer } from "./http/server.js";
import type { Actor } from "./domain/shared.js";
import { fingerprint } from "./domain/shared.js";
import type { Quote } from "./offer/quotes.js";
import type { Completion } from "./field/work.js";
import type { Invoice } from "./settlement/invoice.js";
import type { EvidenceInput } from "./field/evidence.js";
import type { ActionInputs } from "./service/actions.js";

type Client = (method: string, path: string, user: Actor, body?: unknown) => Promise<{ status: number; data: any }>;

function demoClient(port: number): Client {
  return (method, path, user, body) => new Promise((resolve, reject) => {
    const raw = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers: Record<string, string | number> = { "X-Repair-Actor": user.id, "X-Repair-Role": user.role };
    if (raw) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = raw.length;
    }
    const req = request({ host: "127.0.0.1", port, method, path, headers, timeout: 4000 }, res => {
      const chunks: Buffer[] = [];
      res.on("data", (data: Buffer) => chunks.push(data));
      res.on("error", reject);
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode ?? 0, data: JSON.parse(Buffer.concat(chunks).toString()) });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("演示请求超时")));
    req.on("error", reject);
    req.end(raw);
  });
}

export async function demo(): Promise<object> {
  let now = Date.UTC(2026, 11, 3, 1);
  const db = new Ledger(":memory:", () => now);
  const server = repairServer(db);
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    const client = demoClient(port);
    const desk: Actor = { id: "front", role: "desk" };
    const owner: Actor = { id: "customer-a", role: "customer" };
    const tech: Actor = { id: "technician-a", role: "technician" };
    const finance: Actor = { id: "finance-a", role: "finance" };
    const reviewer: Actor = { id: "reviewer-a", role: "reviewer" };
    const start = now + 15 * 60_000;
    const end = start + 3_600_000;
    let attempt = 0;
    const act = async <T>(url: keyof ActionInputs, user: Actor, input: ActionInputs[typeof url], expected = 201): Promise<T> => {
      const response = await client("POST", "/actions", user, { kind: url, token: "demo-" + ++attempt, input });
      assert.equal(response.status, expected, JSON.stringify(response.data));
      return (expected === 201 ? response.data.value : response.data) as T;
    };
    await act("price.publish", desk, {
      id: "sheet", effectiveAt: now,
      entries: [
        { code: "fit", label: "更换进水阀", category: "plumbing", kind: "labor",
          cents: 9500, minutes: 40, minQuantity: 1, maxQuantity: 4, warrantyDays: 30 },
        { code: "valve", label: "进水阀", category: "plumbing", kind: "part",
          cents: 4200, minutes: 0, minQuantity: 1, maxQuantity: 4, warrantyDays: 90 },
      ],
    });await act("shift.register", desk, { id: "morning", employee: tech.id, area: "north",
      categories: ["plumbing"], start, end });
    await act("order.open", owner, { id: "repair", customer: owner.id, category: "plumbing",
      issue: "浴室进水阀渗漏", location: { area: "north", site: "合成小区一号楼", accessNote: "到门口后联系" }, asset: "tap" });
    const quote = await act<Quote>("quote.issue", desk, { id: "offer", order: "repair",
      validUntil: end, selections: [
        { code: "fit", quantity: 1, scope: "浴室洗手台" },
        { code: "valve", quantity: 1, scope: "浴室洗手台" },
      ] });
    await act("quote.confirm", owner, { order: "repair", quote: quote.id, digest: quote.digest });
    const booking = { id: "visit", order: "repair", shift: "morning", start, end };
    const refused = await act<{ code: string }>("visit.schedule", desk, booking, 409);
    assert.equal(refused.code, "STOCK_SHORT");
    await act("stock.adjust", desk, { area: "north", code: "valve", amount: 3, reason: "到货收验", batch: "lot-a" });
    await act("visit.schedule", desk, booking);
    now = start + 60_000;
    await act("visit.begin", tech, { visit: "visit" });
    const workLines = [
      { lineId: "fit", kinds: ["before", "after"] },
      { lineId: "valve", kinds: ["before", "after", "serial"] },
    ] as const;
    for (const line of workLines) {
      const evidenceIds: string[] = [];
      for (const kind of line.kinds) {
        const id = line.lineId + "-" + kind;
        evidenceIds.push(id);
        await act("evidence.record", tech, { id, visit: "visit", kind: kind as EvidenceInput["kind"],
          lineId: line.lineId, sha256: fingerprint(id), note: "合成凭证 " + id });
      }
      await act("work.log", tech, { visit: "visit", lineId: line.lineId, quantity: 1,
        evidenceIds, outcome: "已更换，关闭后观察无滴漏" });
    }
    const signed = await act<Completion>("work.send", tech, { visit: "visit" });
    const invoice = await act<Invoice>("work.confirm", owner, { visit: "visit", digest: signed.digest });
    assert.equal(invoice.originalCents, 13700);
    await act("payment.record", finance, { invoice: invoice.id, cents: 13700, channel: "counter", id: "payment" });
    await act("claim.open", owner, { order: "repair", id: "dispute", lineId: "valve", kind: "charge",
      issue: "材料优惠承诺需要复核", sha256: fingerprint("receipt-note") });
    await act("claim.assess", reviewer, { claim: "dispute", remedy: "refund", cents: 1200, note: "核对原承诺" });
    await act("claim.resolve", reviewer, { claim: "dispute", note: "已核实并调整材料收费" });
    await act("refund.record", finance, { invoice: invoice.id, id: "refund", cents: 1200 });
    const view = await client("GET", "/orders/repair", owner);
    assert.equal(view.data.balance.net, 12500);
    assert.equal(view.data.balance.refundable, 0);
    const report = await client("GET", "/reports/cash?start=" + (start - 900000) + "&end=" + (end + 1), finance);
    assert.equal(report.data.totals.cash, 12500);
    // —— 批次停用与换料流程 ——
    await act("stock.adjust", desk, { area: "north", code: "valve", amount: 2, reason: "第二批到货", batch: "lot-b" });
    await act("price.publish", desk, {
      id: "sheet-2", effectiveAt: now,
      entries: [
        { code: "fit", label: "更换进水阀", category: "plumbing", kind: "labor",
          cents: 9500, minutes: 40, minQuantity: 1, maxQuantity: 4, warrantyDays: 30 },
        { code: "valve", label: "进水阀", category: "plumbing", kind: "part",
          cents: 4200, minutes: 0, minQuantity: 1, maxQuantity: 4, warrantyDays: 90 },
        { code: "valve-2", label: "进水阀（新款）", category: "plumbing", kind: "part",
          cents: 4600, minutes: 0, minQuantity: 1, maxQuantity: 4, warrantyDays: 120 },
      ],
    });
    const start2 = end + 3_600_000;
    const end2 = start2 + 3_600_000;
    await act("shift.register", desk, { id: "evening", employee: tech.id, area: "north",
      categories: ["plumbing"], start: start2, end: end2 });
    await act("order.open", owner, { id: "repair-2", customer: owner.id, category: "plumbing",
      issue: "厨房进水阀老化", location: { area: "north", site: "合成小区二号楼", accessNote: "到门口后联系" }, asset: "tap" });
    const quote2 = await act<Quote>("quote.issue", desk, { id: "offer-2", order: "repair-2",
      validUntil: end2, selections: [
        { code: "fit", quantity: 1, scope: "厨房洗菜盆" },
        { code: "valve", quantity: 1, scope: "厨房洗菜盆" },
      ] });
    await act("quote.confirm", owner, { order: "repair-2", quote: quote2.id, digest: quote2.digest });
    await act("visit.schedule", desk, { id: "visit-2", order: "repair-2", shift: "evening", start: start2, end: end2 });
    await act("batch.block", desk, { batch: "lot-a", reason: "供应商通知该批阀体缺陷，立即停用" });
    const impact = await client("GET", "/batches/lot-a", desk);
    assert.equal(impact.data.reserved.length, 1);
    assert.equal(impact.data.reserved[0].visit, "visit-2");
    assert.equal(impact.data.installed.length, 1);
    assert.equal(impact.data.installed[0].visit, "visit");
    // 同款仍有合格批次：保留原承诺与上门时间
    await act("swap.batch", desk, { visit: "visit-2", line: "valve", batch: "lot-b" });
    // 替成不同型号：按实际价格和质保请客户确认，答复前不占用替代件
    await act("stock.adjust", desk, { area: "north", code: "valve-2", amount: 1, reason: "新款到货", batch: "lot-c" });
    await act("swap.propose", desk, { visit: "visit-2", line: "valve", code: "valve-2", quote: "offer-3", validUntil: end2 });
    const before = await client("GET", "/stock/north/valve-2", desk);
    assert.equal(before.data.held, 0);
    const view2 = await client("GET", "/orders/repair-2", owner);
    const proposal = view2.data.quotes.find((item: Quote) => item.id === "offer-3");
    await act("swap.confirm", owner, { visit: "visit-2", quote: "offer-3", digest: proposal.digest });
    now = start2 + 60_000;
    await act("visit.begin", tech, { visit: "visit-2" });
    for (const line of [{ lineId: "fit", kinds: ["before", "after"] },
      { lineId: "valve-2", kinds: ["before", "after", "serial"] }] as const) {
      const evidenceIds: string[] = [];
      for (const kind of line.kinds) {
        const id = "second-" + line.lineId + "-" + kind;
        evidenceIds.push(id);
        await act("evidence.record", tech, { id, visit: "visit-2", kind: kind as EvidenceInput["kind"],
          lineId: line.lineId, sha256: fingerprint(id), note: "合成凭证 " + id });
      }
      await act("work.log", tech, { visit: "visit-2", lineId: line.lineId, quantity: 1,
        evidenceIds, outcome: "已更换，关闭后观察无滴漏" });
    }
    const signed2 = await act<Completion>("work.send", tech, { visit: "visit-2" });
    const invoice2 = await act<Invoice>("work.confirm", owner, { visit: "visit-2", digest: signed2.digest });
    assert.equal(invoice2.originalCents, 14100);
    const dossier2 = await client("GET", "/orders/repair-2/dossier", owner);
    assert.equal(dossier2.data.materials.items[0].batch, "lot-c");
    return {
      工单: view.data.order.outcome,
      材料不足拦截: refused.code,
      报价与原账单金额分: invoice.originalCents,
      售后结算金额分: view.data.balance.net,
      结算净收分: report.data.totals.cash,
      停用批次受影响预约: impact.data.reserved.length,
      停用批次已安装工单: impact.data.installed.length,
      换料确认账单金额分: invoice2.originalCents,
      实装批次追溯: dossier2.data.materials.items[0].batch,
    };
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    db.close();
  }
}
