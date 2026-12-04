import test from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/persistence/database.js";
import { handlers } from "../src/service/actions.js";
import { stockBalance } from "../src/dispatch/materials.js";
import { batchImpact, offeredVisits, warehouseView } from "../src/service/queries.js";
import { deskQueue } from "../src/operations/worklist.js";
import { finalDossier } from "../src/operations/dossier.js";
import { reconcile } from "../src/operations/reconcile.js";
import { scenario, desk, owner, outsider, tech, digest, start, slot, hour } from "./scenario.js";
import type { Quote } from "../src/offer/quotes.js";
import type { Completion } from "../src/field/work.js";
import type { Invoice } from "../src/settlement/invoice.js";
import type { Batch, MaterialSwap } from "../src/dispatch/materials.js";

function catalogWithPart2(s: ReturnType<typeof scenario>) {
  const sheet = s.db.read().value.catalog.p1!;
  const entries = Object.values(sheet.prices).map(price => ({
    code: price.code, label: price.label, category: price.category, kind: price.kind,
    cents: price.cents, minutes: price.minutes, minQuantity: price.minQuantity,
    maxQuantity: price.maxQuantity, warrantyDays: price.warrantyDays,
  }));
  entries.push({ code: "part2", label: "新款阀门", category: "pipe", kind: "part" as const,
    cents: 4900, minutes: 0, minQuantity: 1, maxQuantity: 3, warrantyDays: 180 });
  s.act("price.publish", desk, { id: "p2", effectiveAt: start + 1, entries });
  s.setTime(start + 2);
}

test("停用后立即拦住预留与登记安装，柜台可查受影响预约与已安装工单", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  s.accepted();
  s.accepted("second", "offer2");
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 2, reason: "入库", batch: "lot-1" });
  s.book();
  s.book("v2", "second", slot + hour, slot + 2 * hour);
  s.setTime(slot + 1);
  s.act("visit.begin", tech, { visit: "v1" });
  const done = s.performed();
  s.act("work.confirm", owner, { visit: "v1", digest: done.digest });
  // 第二张预约已到场，停用通知到达前已登记施工但尚未签收
  s.setTime(slot + hour + 1);
  s.act("visit.begin", tech, { visit: "v2" });
  const fit = ["v2-fit-before", "v2-fit-after"];
  for (const [index, kind] of (["before", "after"] as const).entries()) {
    s.act("evidence.record", tech, { visit: "v2", lineId: "fit", kind, id: fit[index]!, sha256: digest, note: "现场" });
  }
  s.act("work.log", tech, { visit: "v2", lineId: "fit", quantity: 1, evidenceIds: fit, outcome: "止漏" });
  const part = ["v2-part-before", "v2-part-after", "v2-part-serial"];
  for (const [index, kind] of (["before", "after", "serial"] as const).entries()) {
    s.act("evidence.record", tech, { visit: "v2", lineId: "part", kind, id: part[index]!, sha256: digest, note: "现场" });
  }
  s.act("work.log", tech, { visit: "v2", lineId: "part", quantity: 1, evidenceIds: part, outcome: "已安装" });
  s.act("work.log", tech, { visit: "v2", lineId: "trip", quantity: 1, evidenceIds: [], outcome: "已上门" });
  const sent = s.act("work.send", tech, { visit: "v2" }).value as Completion;
  // 仓库停用该批
  const blocked = s.act("batch.block", desk, { batch: "lot-1", reason: "供应商通知阀体缺陷停用" }).value as Batch;
  assert.equal(blocked.blocked?.reason, "供应商通知阀体缺陷停用");
  // 登记安装立即被拦：无论补登施工还是签收扣料
  assert.throws(() => s.act("work.log", tech, {
    visit: "v2", lineId: "part", quantity: 1, evidenceIds: part, outcome: "重装登记",
  }), { code: "BATCH_BLOCKED" });
  assert.throws(() => s.act("work.confirm", owner, { visit: "v2", digest: sent.digest }), { code: "BATCH_BLOCKED" });
  // 继续预留被拦：停用批不再计入可承诺库存
  s.order("third");
  const q3 = s.quote("third", "offer3", slot + 3 * hour);
  s.act("quote.confirm", owner, { order: "third", quote: q3.id, digest: q3.digest });
  assert.throws(() => s.book("v3", "third", slot + 2 * hour, slot + 3 * hour), { code: "STOCK_SHORT" });
  const offer = offeredVisits(s.db, "third", { start: slot, end: slot + 3 * hour }, owner);
  assert.equal(offer.materialReady, false);
  assert.equal(offer.windows.length, 0);
  const balance = stockBalance(s.db.read().value.warehouse, "north", "part");
  assert.deepEqual([balance.onHand, balance.held, balance.blocked, balance.available], [1, 1, 1, 0]);
  // 柜台工作台直接看到受影响预约
  const row = deskQueue(s.db, desk, "await-signoff", 10).items.find(item => item.order === "second");
  assert.ok(row?.detail.includes("lot-1"));
  // 柜台按批次查到受影响预约与已安装工单
  const impact = batchImpact(s.db, "lot-1", desk);
  assert.equal(impact.reserved.length, 1);
  assert.equal(impact.reserved[0]?.visit, "v2");
  assert.equal(impact.reserved[0]?.order, "second");
  assert.deepEqual([impact.reserved[0]?.start, impact.reserved[0]?.end], [slot + hour, slot + 2 * hour]);
  assert.equal(impact.installed.length, 1);
  assert.equal(impact.installed[0]?.visit, "v1");
  assert.equal(impact.installed[0]?.invoice, "repair");
  assert.equal(impact.installed[0]?.items[0]?.used, 1);
  assert.equal(impact.installed[0]?.signed?.by.id, owner.id);
  const stock = warehouseView(s.db, "north", "part", desk);
  assert.equal(stock.batches.find(batch => batch.id === "lot-1")?.blocked?.reason, "供应商通知阀体缺陷停用");
  // 已安装工单的凭据仍显示原批次与签收时间，停用状态成为售后依据
  const dossier = finalDossier(s.db, "repair", owner);
  assert.equal(dossier.materials.items[0]?.batch, "lot-1");
  assert.equal(dossier.materials.items[0]?.used, 1);
  assert.equal(dossier.completion.accepted?.by.id, owner.id);
  assert.equal(dossier.materialBatches[0]?.blocked?.reason, "供应商通知阀体缺陷停用");
  // 换到合格批次后，原完工确认仍可签收
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 1, reason: "合格批次", batch: "lot-2" });
  s.act("swap.batch", desk, { visit: "v2", line: "part", batch: "lot-2" });
  const invoice2 = s.act("work.confirm", owner, { visit: "v2", digest: sent.digest }).value as Invoice;
  assert.equal(invoice2.originalCents, 11700);
  const moved = batchImpact(s.db, "lot-2", desk);
  assert.equal(moved.installed[0]?.visit, "v2");
  // 入账顺序可判定当时哪个承诺成立：停用在先，签收在后
  const kinds = s.db.history(0, 200).map(item => item.kind);
  assert.ok(kinds.indexOf("batch.block") < kinds.lastIndexOf("work.confirm"));
  assert.deepEqual(reconcile(s.db.read().value), []);
});

test("同款合格批次换料保留原承诺与上门时间", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  s.accepted();
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 1, reason: "入库", batch: "lot-1" });
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 1, reason: "另一批", batch: "lot-x" });
  s.book();
  s.act("batch.block", desk, { batch: "lot-x", reason: "另一批也停用" });
  s.act("batch.block", desk, { batch: "lot-1", reason: "停用" });
  assert.throws(() => s.act("swap.batch", desk, { visit: "v1", line: "part", batch: "lot-1" }),
    { code: "BATCH_SAME" });
  assert.throws(() => s.act("swap.batch", desk, { visit: "v1", line: "part", batch: "lot-x" }),
    { code: "BATCH_BLOCKED" });
  assert.throws(() => s.act("swap.batch", desk, { visit: "v1", line: "part", batch: "lot-9" }),
    { code: "NOT_FOUND" });
  assert.throws(() => s.act("swap.batch", desk, { visit: "v1", line: "fit", batch: "lot-1" }),
    { code: "SWAP_LINE" });
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 1, reason: "合格批次", batch: "lot-2" });
  s.act("swap.batch", desk, { visit: "v1", line: "part", batch: "lot-2" });
  const state = s.db.read().value;
  assert.equal(state.warehouse.holds.v1?.items[0]?.batch, "lot-2");
  assert.equal(state.calendar.visits.v1?.start, slot);
  assert.equal(state.orders.repair?.acceptedQuote, "offer");
  assert.ok(state.quotes.offer?.accepted);
  s.setTime(slot + 1);
  s.act("visit.begin", tech, { visit: "v1" });
  const done = s.performed();
  const invoice = s.act("work.confirm", owner, { visit: "v1", digest: done.digest }).value as Invoice;
  assert.equal(invoice.originalCents, 11700);
  const dossier = finalDossier(s.db, "repair", owner);
  assert.equal(dossier.materials.items[0]?.batch, "lot-2");
  assert.deepEqual(reconcile(s.db.read().value), []);
});

test("不同型号换料按实际价格与质保请客户确认，答复前不占用替代件", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  catalogWithPart2(s);
  s.accepted();
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 1, reason: "旧批入库", batch: "lot-1" });
  s.act("stock.adjust", desk, { area: "north", code: "part2", amount: 1, reason: "新款入库", batch: "lot-n" });
  s.book();
  s.act("batch.block", desk, { batch: "lot-1", reason: "停用旧批" });
  assert.throws(() => s.act("swap.propose", desk, {
    visit: "v1", line: "part", code: "part", quote: "q9", validUntil: start + hour,
  }), { code: "SWAP_SAME" });
  assert.throws(() => s.act("swap.propose", desk, {
    visit: "v1", line: "fit", code: "part2", quote: "q9", validUntil: start + hour,
  }), { code: "SWAP_LINE" });
  assert.throws(() => s.act("swap.propose", desk, {
    visit: "v1", line: "part", code: "fit", quote: "q9", validUntil: start + hour,
  }), { code: "SWAP_KIND" });
  const swap = s.act("swap.propose", desk, {
    visit: "v1", line: "part", code: "part2", quote: "offer2", validUntil: start + hour,
  }).value as MaterialSwap;
  assert.equal(swap.state, "pending");
  // 答复前：预留未变、替代件未被占用、原承诺不变
  let state = s.db.read().value;
  assert.equal(state.warehouse.holds.v1?.items[0]?.code, "part");
  assert.equal(state.warehouse.holds.v1?.items[0]?.batch, "lot-1");
  assert.equal(stockBalance(state.warehouse, "north", "part2").held, 0);
  assert.equal(state.orders.repair?.acceptedQuote, "offer");
  assert.equal(state.quotes.offer2?.accepted, undefined);
  // 客户看到的替代报价带实际价格与质保条款
  const proposal = state.quotes.offer2!;
  const line = proposal.lines.find(item => item.id === "part2");
  assert.equal(line?.price.cents, 4900);
  assert.equal(line?.price.warrantyDays, 180);
  // 柜台可在答复前修正提议，旧提议作废且不能确认
  s.act("swap.propose", desk, { visit: "v1", line: "part", code: "part2", quote: "offer3", validUntil: start + hour });
  state = s.db.read().value;
  assert.equal(state.warehouse.swaps.offer2?.state, "superseded");
  assert.notEqual(state.quotes.offer2?.supersededAt, undefined);
  assert.throws(() => s.act("swap.confirm", owner, {
    visit: "v1", quote: "offer2", digest: proposal.digest,
  }), { code: "SWAP_QUOTE" });
  const current = state.quotes.offer3!;
  assert.throws(() => s.act("swap.confirm", owner, { visit: "v1", quote: "offer3", digest }), { code: "QUOTE_DIGEST" });
  assert.throws(() => s.act("swap.confirm", outsider, {
    visit: "v1", quote: "offer3", digest: current.digest,
  }), { code: "OWNER" });
  s.act("swap.confirm", owner, { visit: "v1", quote: "offer3", digest: current.digest });
  state = s.db.read().value;
  assert.equal(state.warehouse.holds.v1?.items[0]?.code, "part2");
  assert.equal(state.warehouse.holds.v1?.items[0]?.batch, "lot-n");
  assert.equal(state.orders.repair?.acceptedQuote, "offer3");
  assert.equal(state.calendar.visits.v1?.quoteId, "offer3");
  assert.equal(state.calendar.visits.v1?.start, slot);
  assert.notEqual(state.quotes.offer?.supersededAt, undefined);
  // 完成施工：账单与质保和这次确认的型号一致
  s.setTime(slot + 1);
  s.act("visit.begin", tech, { visit: "v1" });
  const fit = s.proof("fit", ["before", "after"]);
  s.act("work.log", tech, { visit: "v1", lineId: "fit", quantity: 1, evidenceIds: fit, outcome: "止漏" });
  const part2 = s.proof("part2", ["before", "after", "serial"]);
  s.act("work.log", tech, { visit: "v1", lineId: "part2", quantity: 1, evidenceIds: part2, outcome: "安装新款阀门" });
  s.act("work.log", tech, { visit: "v1", lineId: "trip", quantity: 1, evidenceIds: [], outcome: "已上门" });
  const sent = s.act("work.send", tech, { visit: "v1" }).value as Completion;
  const invoice = s.act("work.confirm", owner, { visit: "v1", digest: sent.digest }).value as Invoice;
  const billed = invoice.lines.find(item => item.id === "part2");
  assert.equal(billed?.centsPerUnit, 4900);
  assert.equal(billed?.warrantyDays, 180);
  assert.equal(invoice.originalCents, 13100);
  assert.equal(invoice.quoteId, "offer3");
  const dossier = finalDossier(s.db, "repair", owner);
  assert.equal(dossier.quote.id, "offer3");
  assert.equal(dossier.materials.items[0]?.batch, "lot-n");
  assert.throws(() => s.act("swap.propose", desk, {
    visit: "v1", line: "part2", code: "part", quote: "offer4", validUntil: start + hour,
  }), { code: "VISIT_STAGE" });
  assert.deepEqual(reconcile(s.db.read().value), []);
});

test("最后一件替代材料只有一张预约能得到，失败方保留可改约记录", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  catalogWithPart2(s);
  s.accepted();
  s.accepted("second", "offerB");
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 2, reason: "旧批入库", batch: "lot-1" });
  s.act("stock.adjust", desk, { area: "north", code: "part2", amount: 1, reason: "新款仅一件", batch: "lot-n" });
  s.book();
  s.book("v2", "second", slot + hour, slot + 2 * hour);
  s.act("batch.block", desk, { batch: "lot-1", reason: "停用" });
  s.act("swap.propose", desk, { visit: "v1", line: "part", code: "part2", quote: "offer2", validUntil: start + hour });
  s.act("swap.propose", desk, { visit: "v2", line: "part", code: "part2", quote: "offer2B", validUntil: start + hour });
  // 先确认者得到最后一件，按原时段继续
  const first = s.db.read().value.quotes.offer2!;
  s.act("swap.confirm", owner, { visit: "v1", quote: "offer2", digest: first.digest });
  // 后确认者失败，但换料记录、原预留与预约全部保留
  const second = s.db.read().value.quotes.offer2B!;
  assert.throws(() => s.act("swap.confirm", owner, { visit: "v2", quote: "offer2B", digest: second.digest }),
    { code: "STOCK_SHORT" });
  let state = s.db.read().value;
  assert.equal(state.warehouse.swaps.offer2B?.state, "pending");
  assert.equal(state.warehouse.holds.v2?.items[0]?.code, "part");
  assert.equal(state.warehouse.holds.v2?.items[0]?.batch, "lot-1");
  assert.equal(state.calendar.visits.v2?.status, "scheduled");
  assert.equal(state.calendar.visits.v2?.start, slot + hour);
  assert.equal(state.orders.second?.acceptedQuote, "offerB");
  // 客户拒绝替代报价后，预约与预留仍在，可再安排
  s.act("quote.decline", owner, { order: "second", quote: "offer2B", reason: "再想想" });
  state = s.db.read().value;
  assert.equal(state.warehouse.swaps.offer2B?.state, "declined");
  assert.equal(state.calendar.visits.v2?.status, "scheduled");
  // 补货后重新提议并确认成功
  s.act("stock.adjust", desk, { area: "north", code: "part2", amount: 1, reason: "新款补货", batch: "lot-m" });
  s.act("swap.propose", desk, { visit: "v2", line: "part", code: "part2", quote: "offer2C", validUntil: start + hour });
  const retry = s.db.read().value.quotes.offer2C!;
  s.act("swap.confirm", owner, { visit: "v2", quote: "offer2C", digest: retry.digest });
  state = s.db.read().value;
  assert.equal(state.warehouse.holds.v2?.items[0]?.batch, "lot-m");
  assert.equal(state.calendar.visits.v2?.start, slot + hour);
  assert.deepEqual(reconcile(state), []);
});

test("最后一件同型号替代批次只能换给一张预约", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  s.accepted();
  s.accepted("second", "offer2");
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 2, reason: "旧批", batch: "lot-1" });
  s.book();
  s.book("v2", "second", slot + hour, slot + 2 * hour);
  s.act("batch.block", desk, { batch: "lot-1", reason: "停用" });
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 1, reason: "合格批仅一件", batch: "lot-2" });
  s.act("swap.batch", desk, { visit: "v1", line: "part", batch: "lot-2" });
  assert.throws(() => s.act("swap.batch", desk, { visit: "v2", line: "part", batch: "lot-2" }),
    { code: "STOCK_SHORT" });
  const state = s.db.read().value;
  assert.equal(state.warehouse.holds.v2?.items[0]?.batch, "lot-1");
  assert.equal(state.calendar.visits.v2?.status, "scheduled");
  assert.equal(state.calendar.visits.v2?.start, slot + hour);
  assert.deepEqual(reconcile(state), []);
});

test("旧停用通知重放返回原回执，重复停用被拒绝", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 1, reason: "入库", batch: "lot-1" });
  const first = s.act("batch.block", desk, { batch: "lot-1", reason: "停用" }, { token: "notice-1" });
  const before = s.db.read().revision;
  const replay = s.act("batch.block", desk, { batch: "lot-1", reason: "停用" }, { token: "notice-1" });
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, first.revision);
  assert.deepEqual(replay.value, first.value);
  assert.equal(s.db.read().revision, before);
  assert.throws(() => s.act("batch.block", desk, { batch: "lot-1", reason: "重复通知" }), { code: "BATCH_BLOCKED" });
  const batch = s.db.read().value.warehouse.batches["lot-1"]!;
  assert.equal(batch.blocked?.stamp.at, (first.value as Batch).blocked?.stamp.at);
});

test("签收与停用同时办理时按入账顺序判定承诺", t => {
  const dir = mkdtempSync(join(tmpdir(), "repair-batch-"));
  const file = join(dir, "repair.sqlite");
  const s = scenario(file);
  const peer = new Ledger(file, () => start);
  t.after(() => { peer.close(); s.db.close(); rmSync(dir, { recursive: true, force: true }); });
  s.seed();
  s.accepted();
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 1, reason: "入库", batch: "lot-1" });
  s.book();
  s.setTime(slot + 1);
  s.act("visit.begin", tech, { visit: "v1" });
  const done = s.performed();
  // 停用通知先入账：原批次的签收不成立
  const notice = { actor: desk, token: "blk", kind: "batch.block", input: { batch: "lot-1", reason: "停用" } };
  peer.transact(notice, (state, at) => handlers["batch.block"](state, notice.input, { at, by: desk }));
  assert.throws(() => s.act("work.confirm", owner, { visit: "v1", digest: done.digest }), { code: "BATCH_BLOCKED" });
  // 换到合格批次后同一完工确认成立，实装批次以入账为准
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 1, reason: "合格批", batch: "lot-2" });
  s.act("swap.batch", desk, { visit: "v1", line: "part", batch: "lot-2" });
  s.act("work.confirm", owner, { visit: "v1", digest: done.digest });
  const journal = s.db.history(0, 100);
  const kinds = journal.map(item => item.kind);
  assert.ok(kinds.indexOf("batch.block") < kinds.lastIndexOf("work.confirm"));
  const state = s.db.read().value;
  assert.equal(state.warehouse.holds.v1?.items[0]?.batch, "lot-2");
  assert.deepEqual(reconcile(state), []);
});
