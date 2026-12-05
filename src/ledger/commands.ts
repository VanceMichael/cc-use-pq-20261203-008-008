import { changeCapacity, createSlot, freezeSlot } from "../booking/calendar.js";
import { cancel, move, reserve, slotLoad } from "../booking/reservations.js";
import { effective, publishPrice } from "../finance/prices.js";
import { generateBill, issueCredit } from "../finance/settlement.js";
import { issueStatement } from "../finance/statements.js";
import { measure, deny } from "../terminal/gates.js";
import { inspect } from "../terminal/clearance.js";
import { issueManifest, issueSupplement } from "../terminal/manifests.js";
import { recordReceipt, resolveReceipt } from "../terminal/receipts.js";
import { acknowledge, claim, confirm, delay, enqueue, receive, deliveryKey, supplement } from "../delivery/mailbox.js";
import { reviewDeparture } from "../terminal/readiness.js";
import { id, requireThat } from "../rules.js";
import type { Context, Data } from "../rules.js";
import { clearBay, loadTrain, place, preventStagedChange, registerBay } from "../terminal/yard.js";
import type { State } from "./state.js";

export function apply(state: State, command: string, input: Data, ctx: Context): unknown {
  switch (command) {
    case "tariff.publish":
      return publishPrice(state.prices, input, ctx);
    case "slot.open": {
      const slot = createSlot(state.slots, input, ctx);
      effective(state.prices, slot.priceBook, slot.opens);
      return slot;
    }
    case "slot.resize":
      return changeCapacity(state.slots, input, slotLoad(state.bookings, id(input.slot)), ctx);
    case "slot.freeze":
      return freezeSlot(state.slots, input, ctx);
    case "booking.reserve":
      return reserve(state.bookings, state.slots, state.prices, input, ctx);
    case "booking.move":
      return move(state.bookings, state.slots, input, ctx);
    case "booking.cancel":
      return cancel(state.bookings, state.slots, input, ctx);
    case "yard.open":
      return registerBay(state.yard, input, ctx);
    case "yard.place":
      return place(state.yard, state.gates, state.bookings, state.slots, input, ctx);
    case "yard.remove":
      return clearBay(state.yard, input, ctx);
    case "gate.measure":
      preventStagedChange(state.yard, id(input.booking));
      return measure(state.gates, state.bookings, state.slots, input, ctx);
    case "gate.deny":
      preventStagedChange(state.yard, id(input.booking));
      return deny(state.gates, state.refusals, state.bookings, state.slots, input, ctx);
    case "gate.inspect":
      return inspect(state.decisions, state.gates, state.bookings, state.slots, input, ctx);
    case "manifest.issue": {
      const { token, ...payload } = input;
      if (token !== undefined) {
        const preview = reviewDeparture(state, {slot: input.slot}, ctx);
        requireThat(token === preview.token, "departure-preview-stale", preview.slot);
      }
      const manifest = issueManifest(state.manifests, state.slots, state.bookings, state.gates, state.decisions,
        state.refusals, payload, ctx);
      loadTrain(state.yard, manifest.rows, ctx);
      enqueue(state.mailbox, "manifest", manifest.id, manifest.destination, manifest.hash, ctx,
        { sender: manifest.origin, parties: [manifest.origin, manifest.destination] });
      return manifest;
    }
    case "manifest.supplement": {
      const supplementRecord = issueSupplement(state.manifests, input, ctx);
      supplement(state.mailbox, "supplement", supplementRecord.id, supplementRecord.destination,
        supplementRecord.hash, deliveryKey("manifest", supplementRecord.manifest), ctx);
      return supplementRecord;
    }
    case "receipt.record": {
      const receipt = recordReceipt(state.receiving, state.manifests, state.bookings, input, ctx,
        id => Boolean(state.mailbox[deliveryKey("supplement", id)]?.ack));
      const manifest = state.manifests.items[receipt.manifest]!;
      const prerequisites = receipt.deliveries
        .map(item => deliveryKey(item.topic, item.item))
        .filter(key => Boolean(state.mailbox[key]));
      enqueue(state.mailbox, "receipt", receipt.id, manifest.origin, receipt.hash, ctx,
        { sender: receipt.terminal, parties: [receipt.terminal, manifest.origin], prerequisites });
      return receipt;
    }
    case "receipt.resolve":
      return resolveReceipt(state.receiving, state.manifests, state.bookings, input, ctx);
    case "bill.issue":
      return generateBill(state.ledger, state.slots, state.bookings, state.manifests, state.receiving,
        state.refusals, input, ctx);
    case "bill.credit":
      return issueCredit(state.ledger, input, ctx);
    case "statement.issue": {
      const statement = issueStatement(state.statements, state.ledger, state.manifests, state.bookings, input, ctx);
      enqueue(state.mailbox, "statement", statement.id, statement.carrier, statement.hash, ctx,
        { sender: "finance", parties: [statement.carrier] });
      return statement;
    }
    case "delivery.claim":
      return claim(state.mailbox, input, ctx);
    case "delivery.receive":
      return receive(state.mailbox, input, ctx);
    case "delivery.ack":
      return acknowledge(state.mailbox, input, ctx);
    case "delivery.confirm":
      return confirm(state.mailbox, input, ctx);
    case "delivery.retry":
      return delay(state.mailbox, input, ctx);
    default:
      requireThat(false, "operation-not-found", command, 404);
  }
}
