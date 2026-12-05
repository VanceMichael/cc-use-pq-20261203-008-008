import { test } from "node:test";
import { strict as assert } from "node:assert";
import { Session, blocked } from "./session.js";
import { base, evidence, finance } from "../src/operations/fixtures.js";
import { digest } from "../src/rules.js";
import { inspectState } from "../src/ledger/audit.js";
import type { DeliveryView } from "../src/delivery/mailbox.js";
import type { Actor } from "../src/rules.js";
import type { Supplement } from "../src/terminal/manifests.js";
import type { ReceiptBatch, Resolution } from "../src/terminal/receipts.js";

const destination = { name: "relay-vte", role: "relay", scope: "vientiane" } as const;
const origin = { name: "relay-kmg", role: "relay", scope: "kunming" } as const;
const outsider = { name: "relay-xx", role: "relay", scope: "elsewhere" } as const;
const receiver = { name: "receiver", role: "receiver", scope: "vientiane" } as const;
const clerk = { name: "clerk", role: "clerk", scope: "kunming" } as const;

function dispatch(s: Session) {
  const slot = s.bootstrap();
  const booking = s.book("alpha", 300, 1);
  const note = s.weigh("alpha", booking.revision, 290, 1);
  s.approve("alpha", note);
  s.place("alpha", note.result);
  return s.depart(slot.revision).result;
}

function pendingOf(s: Session, actor: Actor, filter: Record<string, string> = {}) {
  return s.query<{ pending: DeliveryView[] }>(actor, "delivery.pending", filter).pending;
}

function receipts(s: Session, actor: Actor) {
  return pendingOf(s, actor, { topic: "receipt" });
}

function claim(s: Session, actor: Actor, count = 4) {
  return s.command<DeliveryView[]>(actor, "delivery.claim", { count, duration: 600 }).result;
}

/** Drive the manifest to acceptance and return the receipt delivery. */
function arrive(s: Session, manifest: ReturnType<typeof dispatch>) {
  s.receive(manifest, "alpha", 290, 1);
  const [head] = claim(s, destination);
  s.command(destination, "delivery.ack", { id: head!.id, lease: head!.lease!.id,
    artifact: manifest.hash, evidence: evidence("5") });
  return claim(s, origin)[0]!;
}

test("同一列车的回执要等清单接受，别的列车与无关联材料照常投递", t => {
  const s = new Session();
  t.after(() => s.close());
  const manifest = dispatch(s);
  s.receive(manifest, "alpha", 290, 1);

  const queue = receipts(s, origin);
  assert.deepEqual(queue.map(item => [item.id, item.status, item.blockedBy, item.blockedReason]),
    [["receipt.receipt-alpha", "blocked", "manifest.manifest-one", "prerequisite-not-accepted"]],
  );
  assert.equal(queue[0]!.pending, false);
  assert.deepEqual(claim(s, origin), []);
  assert.deepEqual(receipts(s, outsider), []);
  blocked(() => s.query(outsider, "delivery.status", { id: "receipt.receipt-alpha" }), "forbidden-scope");

  const [head] = claim(s, destination);
  assert.equal(head!.claimed, true);
  blocked(() => s.command(destination, "delivery.ack", { id: head!.id, lease: "fabricated",
    artifact: manifest.hash, evidence: evidence("5") }), "stale-lease");
  s.now += 100;
  s.command(destination, "delivery.ack", { id: head!.id, lease: head!.lease!.id,
    artifact: manifest.hash, evidence: evidence("5") });
  const next = claim(s, origin)[0]!;
  assert.equal(next.status, "claimed");
  assert.equal(next.prerequisiteCleared, true);
  assert.equal(next.blockedBy, undefined);
});

test("对方收到前件但仍在复查时，后续材料保留为已收未认并指明缺哪份接受", t => {
  const s = new Session();
  t.after(() => s.close());
  const manifest = dispatch(s);
  s.now += 500;
  s.receive(manifest, "alpha", 290, 1);
  const [head] = claim(s, destination);
  s.now += 100;
  s.command(destination, "delivery.receive", { id: head!.id, lease: head!.lease!.id, artifact: manifest.hash });
  const lease = s.store.query(state => state.mailbox["manifest.manifest-one"]!.lease!.id);
  const waiting = receipts(s, origin)[0]!;
  assert.equal(waiting.id, "receipt.receipt-alpha");
  assert.equal(waiting.status, "blocked");
  assert.equal(waiting.blockedReason, "prerequisite-received");
  assert.equal(waiting.missing?.status, "received");
  const board = s.query<{ deliveries: DeliveryView[] }>(origin, "handover.board", { slot: "slot-one" });
  const earlier = board.deliveries.find(item => item.id === "manifest.manifest-one")!;
  assert.equal(earlier.receivedUnconfirmed, true);
  assert.equal(earlier.acknowledged, false);
  assert.equal(earlier.prerequisiteCleared, undefined);
  s.command(destination, "delivery.confirm", { id: head!.id, lease,
    artifact: manifest.hash, evidence: evidence("5"), late: true });
  assert.equal(receipts(s, origin)[0]!.status, "pending");
});

test("补充装车说明沿用原清单编号与校验值，回执引用实际接受的成套材料", t => {
  const s = new Session();
  t.after(() => s.close());
  const manifest = dispatch(s);
  const supplement = s.command<Supplement>(clerk, "manifest.supplement", { id: "extra-one",
    manifest: manifest.id, hash: manifest.hash, note: "附加装车交接说明：门封复检记录", evidence: evidence("1") }).result;
  assert.equal(supplement.manifest, manifest.id);
  assert.equal(supplement.manifestHash, manifest.hash);
  assert.equal(supplement.origin, "kunming");
  assert.ok(pendingOf(s, destination).some(item => item.id === "supplement.extra-one"
    && item.blockedBy === "manifest.manifest-one"));

  const [head] = claim(s, destination, 1);
  s.command(destination, "delivery.ack", { id: head!.id, lease: head!.lease!.id,
    artifact: manifest.hash, evidence: evidence("5") });
  const [extra] = claim(s, destination, 1);
  assert.equal(extra!.id, "supplement.extra-one");
  s.command(destination, "delivery.ack", { id: extra!.id, lease: extra!.lease!.id,
    artifact: supplement.hash, evidence: evidence("6") });

  s.now = base + 9_000;
  blocked(() => s.command(receiver, "receipt.record", { id: "arrival", manifest: manifest.id,
    hash: manifest.hash, supplement: "extra-two", rows: [{
      booking: "alpha", at: s.now, load: { kg: 290, units: 1 }, seal: "seal-alpha", evidence: evidence("c"),
    }] }), "missing-record");
  const batch = s.command<ReceiptBatch>(receiver, "receipt.record", { id: "arrival", manifest: manifest.id,
    hash: manifest.hash, supplement: supplement.id, rows: [{
      booking: "alpha", at: s.now, load: { kg: 270, units: 1 }, seal: "seal-alpha",
      evidence: evidence("c"), explanation: "复磅差异",
    }] }).result;
  assert.deepEqual(batch.supplements, [supplement.id]);
  assert.equal(batch.basis, digest({ manifest: manifest.hash, supplements: [supplement.hash] }));
  assert.equal(batch.rows[0]!.status, "disputed");

  const ruling = s.command<Resolution>({ name: "judge", role: "clerk", scope: "vientiane" },
    "receipt.resolve", { booking: "alpha", receipt: batch.rows[0]!.hash, basis: "destination",
      evidence: evidence("d"), reason: "按附加说明复核" }).result;
  assert.equal(ruling.basis, batch.basis);
  assert.deepEqual(inspectState(s.store.inspect().state), []);
});

test("迟到确认仍归原工人租约，重领的租约不能挪作新工人的确认", t => {
  const s = new Session();
  t.after(() => s.close());
  const manifest = dispatch(s);
  const first = { ...destination, name: "worker-one" };
  const second = { ...destination, name: "worker-two" };
  const [old] = claim(s, first);
  s.now += 700;
  const [fresh] = claim(s, second);
  assert.equal(fresh!.attempt, 2);
  const evidenceA = evidence("7");
  s.command(second, "delivery.confirm", { id: fresh!.id, lease: old!.lease!.id,
    artifact: manifest.hash, evidence: evidenceA, late: true });
  const stored = s.store.query(state => state.mailbox["manifest.manifest-one"]!);
  assert.equal(stored.ack?.lease, old!.lease!.id);
  assert.equal(stored.ack?.operator, "worker-one");
  assert.equal(stored.acceptances.length, 1);
  blocked(() => s.command(second, "delivery.ack", { id: fresh!.id, lease: fresh!.lease!.id,
    artifact: manifest.hash, evidence: evidenceA }), "stale-lease");
  const replay = s.command<DeliveryView>(destination, "delivery.confirm", { id: fresh!.id, lease: old!.lease!.id,
    artifact: manifest.hash, evidence: evidenceA });
  assert.equal(replay.result.ack?.lease, old!.lease!.id);
  blocked(() => s.command(destination, "delivery.confirm", { id: fresh!.id, lease: fresh!.lease!.id,
    artifact: manifest.hash, evidence: evidenceA }), "already-accepted");
  blocked(() => s.command(destination, "delivery.confirm", { id: fresh!.id, lease: old!.lease!.id,
    artifact: manifest.hash, evidence: evidence("8"), late: true }), "already-accepted");
  s.now += 1_000;
  s.receive(manifest, "alpha", 290, 1);
  assert.equal(receipts(s, origin)[0]!.status, "pending");
});

test("对账的第三方收件人按本次交接关系领取对账单，失败原因与待办可见", t => {
  const s = new Session();
  t.after(() => s.close());
  const manifest = dispatch(s);
  const receipt = arrive(s, manifest);
  s.command(origin, "delivery.ack", { id: receipt.id, lease: receipt.lease!.id,
    artifact: receipt.artifact, evidence: evidence("9") });
  const booking = s.store.query(state => state.bookings.alpha!);
  s.command(finance, "bill.issue", { id: "bill", booking: "alpha", revision: booking.revision });
  const period = { carrier: "acme", from: base, to: s.now };
  const preview = s.query<{ token: string }>(finance, "statement.preview", period);
  s.command(finance, "statement.issue", { ...period, id: "close", token: preview.token });
  const audit = { name: "reconcile", role: "finance", scope: "audit-house" } as const;
  assert.deepEqual(s.command<DeliveryView[]>({ name: "relay-out", role: "relay", scope: "outsider" },
    "delivery.claim", { count: 1, duration: 100 }).result, []);
  assert.deepEqual(pendingOf(s, audit).map(item => item.id), ["statement.close"]);
  const [statement] = claim(s, audit);
  assert.equal(statement!.claimed, true);
  s.command(audit, "delivery.receive", { id: statement!.id, lease: statement!.lease!.id,
    artifact: statement!.artifact });
  s.now += 100;
  s.command(audit, "delivery.retry", { id: statement!.id, lease: statement!.lease!.id,
    reason: "对账口径需复核" });
  const status = s.query<DeliveryView>(audit, "delivery.status", { id: statement!.id });
  assert.equal(status.lastError, "对账口径需复核");
  assert.equal(status.receivedUnconfirmed, true);
  assert.equal(status.status, "received");
  const board = s.query<{ deliveries: DeliveryView[] }>(finance, "handover.board", { slot: "slot-one" });
  assert.ok(board.deliveries.some(item => item.id === "statement.close"));
});
