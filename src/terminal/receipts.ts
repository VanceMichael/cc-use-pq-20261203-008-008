import type { Bookings } from "../booking/reservations.js";
import { lookup, allow, scoped, id, available, requireThat, fields, distinct,
  object, list, option, exactInstant, fingerprint, digest, text, integer } from "../rules.js";
import type { Context, Data } from "../rules.js";
import { normalizeLoad } from "../booking/calendar.js";
import type { WindowLoad } from "../booking/calendar.js";
import { findManifestRow } from "./manifests.js";
import type { Manifests, Manifest, ManifestRow, Supplement } from "./manifests.js";

type Supplements = Supplement[];

/** A receiver can only cite a supplement it has already been accepted. */
export type AcceptedSupplements = (id: string) => boolean;

export interface ReceiptRow {
  booking: string;
  manifest: string;
  measured: WindowLoad;
  seal: string;
  status: "matched" | "disputed";
  explanation?: string;
  evidence: string;
  at: number;
  recordedBy: string;
  hash: string;
}

export interface ReceiptBatch {
  id: string;
  manifest: string;
  /** The exact accepted material the batch was written against: the manifest
   *  plus any supplements that had been issued when it was recorded. */
  basis: string;
  supplements: string[];
  terminal: string;
  at: number;
  rows: ReceiptRow[];
  /** Deliveries this batch moves on from, so the acknowledgement can wait for
   *  their acceptance instead of overtaking them. */
  deliveries: { topic: "manifest" | "supplement"; item: string }[];
  hash: string;
}

export interface Resolution {
  booking: string;
  receipt: string;
  /** The accepted material set the disputed receipt was recorded against. */
  basis: string;
  recordedBy: string;
  evidence: string;
  reason: string;
  billable: WindowLoad;
  at: number;
  hash: string;
}

export interface Receiving {
  batches: Record<string, ReceiptBatch>;
  byBooking: Record<string, { batch: string; index: number }>;
  resolutions: Record<string, Resolution>;
}

function compare(expected: ManifestRow, measured: WindowLoad, seal: string): boolean {
  return seal === expected.seal && measured.kg === expected.load.kg && measured.units === expected.load.units;
}

function decodeRow(raw: unknown, manifest: Manifest, bookings: Bookings, receiving: Receiving, ctx: Context) {
  const item = object(raw, "receipt row");
  fields(item, ["booking", "at", "load", "seal", "evidence", "explanation"]);
  const key = id(item.booking, "booking");
  available(receiving.byBooking, key, "booking receipt");
  const booking = lookup(bookings, key, "booking");
  requireThat(booking.state === "departed", "receipt-state", key);
  const expected = findManifestRow(manifest, key);
  const measured = normalizeLoad(item.load);
  const seal = id(item.seal, "seal");
  const at = exactInstant(item.at, ctx.now);
  requireThat(at >= manifest.issuedAt, "receipt-time", "handoff must follow manifest");
  const status = compare(expected, measured, seal) ? "matched" : "disputed";
  const explanation = status === "disputed" ? text(item.explanation, "difference reason") : undefined;
  const body = {
    booking: key, manifest: manifest.id, measured, seal, status, explanation,
    evidence: fingerprint(item.evidence), at, recordedBy: ctx.actor.name,
  } as const;
  return { ...body, hash: digest(body) };
}

export function recordReceipt(receiving: Receiving, manifests: Manifests, bookings: Bookings, input: Data, ctx: Context,
  accepted: AcceptedSupplements = () => true) {
  allow(ctx.actor, "receiver");
  fields(input, ["id", "manifest", "hash", "supplement", "rows"]);
  const key = id(input.id);
  available(receiving.batches, key, "receipt batch");
  const manifest = lookup(manifests.items, id(input.manifest), "manifest");
  scoped(ctx.actor, manifest.destination);
  requireThat(manifest.hash === input.hash, "manifest-version", manifest.id);
  const issued = Object.values(manifests.supplements)
    .filter(item => item.manifest === manifest.id)
    .sort((a, b) => a.issuedAt - b.issuedAt || a.id.localeCompare(b.id));
  let supplements: Supplements = [];
  if (input.supplement !== undefined) {
    const cited = lookup(manifests.supplements, id(input.supplement, "supplement"), "supplement");
    requireThat(cited.manifest === manifest.id && cited.manifestHash === manifest.hash
      && accepted(cited.id), "supplement-source", cited.id);
    const expected = issued.filter(item => item.issuedAt <= cited.issuedAt && accepted(item.id)).at(-1);
    requireThat(expected?.id === cited.id, "supplement-version", cited.id);
    supplements = issued.filter(item => item.issuedAt <= cited.issuedAt && accepted(item.id));
  }
  const basis = digest({ manifest: manifest.hash, supplements: supplements.map(item => item.hash) });
  const rows = list(input.rows, "receipts", raw => decodeRow(raw, manifest, bookings, receiving, ctx));
  distinct(rows.map(row => row.booking), "received booking");
  const deliveries = [{ topic: "manifest" as const, item: manifest.id },
    ...supplements.map(item => ({ topic: "supplement" as const, item: item.id }))];
  const body = { id: key, manifest: manifest.id, basis, supplements: supplements.map(item => item.id),
    terminal: manifest.destination, at: ctx.now, rows, deliveries };
  const batch = { ...body, hash: digest(body) };
  receiving.batches[key] = batch;
  rows.forEach((row, index) => {
    receiving.byBooking[row.booking] = { batch: key, index };
    if (row.status === "matched") {
      bookings[row.booking]!.state = "received";
    }
    bookings[row.booking]!.revision = ctx.revision;
  });
  return batch;
}

export function receiptFor(receiving: Receiving, booking: string): ReceiptRow {
  const link = lookup(receiving.byBooking, booking, "receipt reference");
  const batch = lookup(receiving.batches, link.batch, "receipt batch");
  const row = batch.rows[link.index];
  requireThat(row?.booking === booking, "receipt-reference", booking, 500);
  return row;
}

function receiptLink(receiving: Receiving, booking: string): string {
  return lookup(receiving.byBooking, booking, "receipt reference").batch;
}

export function resolveReceipt(receiving: Receiving, manifests: Manifests, bookings: Bookings, input: Data, ctx: Context) {
  allow(ctx.actor, "clerk");
  fields(input, ["booking", "receipt", "basis", "evidence", "reason"]);
  const key = id(input.booking, "booking");
  available(receiving.resolutions, key, "receipt resolution");
  const receipt = receiptFor(receiving, key);
  requireThat(receipt.status === "disputed" && receipt.hash === input.receipt, "receipt-version", key);
  const manifest = lookup(manifests.items, receipt.manifest, "manifest");
  scoped(ctx.actor, manifest.destination);
  requireThat(receipt.recordedBy !== ctx.actor.name, "independent-review", "recipient must not resolve", 403);
  const evidence = fingerprint(input.evidence);
  requireThat(evidence !== receipt.evidence, "independent-evidence", "resolution needs separate evidence");
  const expected = findManifestRow(manifest, key);
  const source = option(input.basis, ["origin", "destination"] as const, "ruling basis");
  const basis = lookup(receiving.batches, receiptLink(receiving, key), "receipt batch").basis;
  const body = { booking: key, receipt: receipt.hash, basis, evidence,
    reason: text(input.reason, "ruling reason"),
    billable: source === "origin" ? expected.load : receipt.measured,
    recordedBy: ctx.actor.name, at: ctx.now };
  const decision = { ...body, hash: digest(body) };
  receiving.resolutions[key] = decision;
  const booking = lookup(bookings, key, "booking");
  booking.state = "received";
  booking.revision = ctx.revision;
  return decision;
}

export function unsettled(manifest: Manifest, receiving: Receiving): string[] {
  return manifest.rows.filter(row => {
    if (!receiving.byBooking[row.booking]) {
      return true;
    }
    const receipt = receiptFor(receiving, row.booking);
    return receipt.status === "disputed" && !receiving.resolutions[row.booking];
  }).map(row => row.booking);
}
