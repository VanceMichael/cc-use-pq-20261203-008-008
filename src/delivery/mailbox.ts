import { allow, available, digest, exactInstant, fields, fingerprint, id, integer,
  lookup, requireThat, text } from "../rules.js";
import type { Actor, Context, Data } from "../rules.js";

export type Topic = "manifest" | "receipt" | "statement" | "supplement";

export interface Lease {
  id: string;
  operator: string;
  grantedAt: number;
  until: number;
}

/** Evidence that the counterpart accepted an artifact. The evidence can be
 *  submitted while the lease it belongs to is still current, or later, after
 *  the dispatch link has recovered. */
export interface Acceptance {
  lease: string;
  operator: string;
  artifact: string;
  evidence: string;
  acknowledgedAt: number;
  reportedAt: number;
  submittedBy: string;
}

/** A receiving record is deliberately weaker than an acceptance. It says the
 *  counterpart has the artifact in hand and is reviewing it; business work that
 *  depends on it must keep waiting until the acceptance is recorded. */
export interface Receipt {
  lease: string;
  artifact: string;
  at: number;
  by: string;
}

export interface Delivery {
  id: string;
  topic: Topic;
  item: string;
  /** The party that must handle the delivery. */
  audience: string;
  /** The party that emitted the artifact. */
  sender: string;
  /** Origin and destination (or carrier for statements) of this handover. */
  parties: string[];
  artifact: string;
  position: number;
  attempt: number;
  notBefore: number;
  /** Deliveries whose acceptance must be on record before this one may be
   *  claimed. Unrelated trains never share a prerequisite. */
  prerequisites: string[];
  lease?: Lease;
  /** Every lease ever issued, including the current one. This is what lets a
   *  late acceptance stay attached to the worker that actually made it. */
  history: Lease[];
  received?: Receipt;
  acceptances: Acceptance[];
  lastError?: string;
  ack?: Acceptance;
}

export type Mailbox = Record<string, Delivery>;

export interface Envelope {
  sender?: string;
  parties?: string[];
  prerequisites?: string[];
}

export function deliveryKey(topic: Topic, item: string): string {
  return topic + "." + item;
}

export function enqueue(mail: Mailbox, topic: Topic, item: string, audience: string, artifact: string,
  ctx: Context, envelope: Envelope = {}): Delivery {
  const key = deliveryKey(topic, item);
  available(mail, key, "delivery");
  const prerequisites = envelope.prerequisites ?? [];
  for (const prerequisite of prerequisites) {
    requireThat(Object.hasOwn(mail, prerequisite), "missing-prerequisite", prerequisite, 400);
    requireThat(prerequisite !== key, "delivery-cycle", key, 400);
  }
  const message: Delivery = {
    id: key, topic, item, audience, artifact,
    sender: envelope.sender ?? audience,
    parties: envelope.parties ?? [envelope.sender ?? audience, audience].filter(unique =>
      typeof unique === "string"),
    position: ctx.revision,
    attempt: 0,
    notBefore: ctx.now,
    prerequisites,
    history: [],
    acceptances: [],
  };
  mail[key] = message;
  return message;
}

/** Attach a supplementary artifact to the delivery it extends, keeping the
 *  original item and checksum as the cited source. */
export function supplement(mail: Mailbox, topic: Topic, item: string, audience: string, artifact: string,
  source: string, ctx: Context): Delivery | undefined {
  const key = deliveryKey(topic, item);
  const origin = mail[source];
  if (!origin) {
    return undefined;
  }
  available(mail, key, "delivery");
  const message: Delivery = {
    id: key, topic, item, audience, artifact,
    sender: origin.parties[0] ?? audience,
    parties: [...origin.parties],
    position: ctx.revision,
    attempt: 0,
    notBefore: ctx.now,
    prerequisites: [source],
    history: [],
    acceptances: [],
  };
  mail[key] = message;
  return message;
}

const handlerRoles = ["relay", "receiver", "finance"] as const;
const viewerRoles = ["relay", "receiver", "finance", "clerk", "carrier", "planner"] as const;

function mayView(actor: Actor, message: Delivery): boolean {
  if (actor.role === "finance" || actor.role === "planner") {
    return true;
  }
  return message.parties.includes(actor.scope);
}

/** Receiving is decided by the relationship of this particular handover, not
 *  by a free-standing scope. Third-party reconciliation recipients are
 *  attached to the statement delivery as its audience. */
function mayHandle(actor: Actor, message: Delivery): boolean {
  if (actor.scope === message.audience) {
    return true;
  }
  return message.topic === "statement" && actor.role === "finance";
}

function scopeCheck(actor: Actor, message: Delivery): void {
  requireThat(mayHandle(actor, message), "forbidden-scope", message.id, 403);
}

function visible(mail: Mailbox, ctx: Context): Delivery[] {
  return Object.values(mail)
    .filter(message => mayView(ctx.actor, message))
    .sort((left, right) => left.position - right.position || left.id.localeCompare(right.id));
}

interface Missing {
  id: string;
  topic: Topic;
  item: string;
  artifact: string;
  status: DeliveryStatus;
  reason: "missing-prerequisite" | "prerequisite-not-accepted" | "prerequisite-received";
}

type DeliveryStatus = "pending" | "blocked" | "claimed" | "received" | "accepted";

/** Returns the first prerequisite whose acceptance is still missing. The
 *  caller can therefore point at the exact acceptance that has to arrive. */
function missingAcceptance(mail: Mailbox, message: Delivery, now: number,
  seen = new Set<string>()): Missing | undefined {
  if (seen.has(message.id)) {
    return { id: message.id, topic: message.topic, item: message.item, artifact: message.artifact,
      status: "blocked", reason: "missing-prerequisite" };
  }
  seen.add(message.id);
  for (const key of message.prerequisites) {
    const prerequisite = mail[key];
    if (!prerequisite) {
      return { id: key, topic: key.split(".")[0] as Topic, item: key.slice(key.indexOf(".") + 1),
        artifact: "", status: "blocked", reason: "missing-prerequisite" };
    }
    if (!prerequisite.ack) {
      return { id: prerequisite.id, topic: prerequisite.topic, item: prerequisite.item,
        artifact: prerequisite.artifact,
        status: statusAt(mail, prerequisite, now),
        reason: prerequisite.received ? "prerequisite-received" : "prerequisite-not-accepted" };
    }
  }
  return undefined;
}

function prerequisiteCleared(mail: Mailbox, message: Delivery, now: number): boolean {
  return missingAcceptance(mail, message, now) === undefined;
}

/** A time-aware status for queries. */
function statusAt(mail: Mailbox, message: Delivery, now: number): DeliveryStatus {
  if (message.ack) {
    return "accepted";
  }
  if (missingAcceptance(mail, message, now)) {
    return "blocked";
  }
  if (message.received) {
    return "received";
  }
  if (message.lease && message.lease.until > now) {
    return "claimed";
  }
  return "pending";
}

export interface DeliveryView {
  id: string;
  topic: Topic;
  item: string;
  artifact: string;
  audience: string;
  sender: string;
  parties: string[];
  attempt: number;
  status: DeliveryStatus;
  pending: boolean;
  claimed: boolean;
  received: boolean;
  receivedUnconfirmed: boolean;
  acknowledged: boolean;
  prerequisite?: string;
  prerequisites: string[];
  prerequisiteCleared?: boolean;
  blockedBy?: string;
  missing?: Missing;
  blockedReason?: Missing["reason"];
  lastError?: string;
  receivedAt?: number;
  receivedBy?: string;
  lease?: Lease;
  ack?: Acceptance;
  acceptances: Acceptance[];
}

export function view(mail: Mailbox, message: Delivery, now: number): DeliveryView {
  const missing = missingAcceptance(mail, message, now);
  const state = statusAt(mail, message, now);
  return {
    id: message.id,
    topic: message.topic,
    item: message.item,
    artifact: message.artifact,
    audience: message.audience,
    sender: message.sender,
    parties: message.parties,
    attempt: message.attempt,
    status: state,
    pending: state === "pending",
    claimed: state === "claimed",
    received: message.received !== undefined,
    receivedUnconfirmed: message.received !== undefined && message.ack === undefined,
    acknowledged: message.ack !== undefined,
    prerequisite: message.prerequisites[0],
    prerequisites: message.prerequisites,
    prerequisiteCleared: message.prerequisites.length > 0 ? missing === undefined : undefined,
    blockedBy: missing?.id,
    missing: missing && { id: missing.id, topic: missing.topic, item: missing.item,
      artifact: missing.artifact, status: missing.status, reason: missing.reason },
    blockedReason: missing?.reason,
    lastError: message.lastError,
    receivedAt: message.received?.at,
    receivedBy: message.received?.by,
    lease: message.lease,
    ack: message.ack,
    acceptances: message.acceptances,
  };
}

function claimable(mail: Mailbox, ctx: Context, message: Delivery): boolean {
  return !message.ack && mayHandle(ctx.actor, message) && prerequisiteCleared(mail, message, ctx.now)
    && message.notBefore <= ctx.now
    && (message.lease === undefined || message.lease.until <= ctx.now);
}

export function pending(mail: Mailbox, input: Data, ctx: Context) {
  allow(ctx.actor, ...viewerRoles);
  fields(input, ["topic", "item", "manifest", "slot", "id"]);
  const topic = input.topic === undefined ? undefined : text(input.topic, "delivery topic");
  const filters: string[] = [];
  if (input.id !== undefined) {
    filters.push(id(input.id, "delivery"));
  }
  if (input.topic !== undefined) {
    filters.push("topic:" + topic);
  }
  if (input.item !== undefined) {
    filters.push("item:" + id(input.item, "delivery item"));
  }
  if (input.manifest !== undefined) {
    filters.push("item:" + id(input.manifest, "manifest"));
  }
  const items = visible(mail, ctx)
    .filter(message => !message.ack)
    .filter(message => filters.length === 0 || filters.some(filter => filter === message.id
      || filter === "topic:" + message.topic
      || filter === "item:" + message.item))
    .map(message => view(mail, message, ctx.now));
  return { pending: items };
}

export function status(mail: Mailbox, input: Data, ctx: Context) {
  allow(ctx.actor, ...viewerRoles);
  fields(input, ["id"]);
  const message = lookup(mail, id(input.id, "delivery"), "delivery");
  requireThat(mayView(ctx.actor, message), "forbidden-scope", message.id, 403);
  return view(mail, message, ctx.now);
}

export function claim(mail: Mailbox, input: Data, ctx: Context) {
  allow(ctx.actor, ...handlerRoles);
  fields(input, ["count", "duration"]);
  const count = integer(input.count, "maximum deliveries", 1, 32);
  const duration = integer(input.duration, "lease milliseconds", 100, 60_000);
  const picked = visible(mail, ctx)
    .filter(message => claimable(mail, ctx, message))
    .slice(0, count);
  for (const message of picked) {
    message.attempt += 1;
    const lease: Lease = {
      id: digest({ worker: ctx.actor.name, sequence: ctx.revision, id: message.id, attempt: message.attempt }),
      operator: ctx.actor.name,
      grantedAt: ctx.now,
      until: ctx.now + duration,
    };
    message.lease = lease;
    message.history.push(lease);
  }
  return picked.map(message => view(mail, message, ctx.now));
}

function active(mail: Mailbox, input: Data, ctx: Context): Delivery {
  allow(ctx.actor, ...handlerRoles);
  const message = lookup(mail, id(input.id, "delivery"), "delivery");
  scopeCheck(ctx.actor, message);
  requireThat(!message.ack && message.lease?.id === input.lease && message.lease?.operator === ctx.actor.name
    && message.lease.until > ctx.now,
  "stale-lease", "delivery can only be resolved by current lease");
  return message;
}

/** The counterpart has the artifact in hand but is still reviewing it. This
 *  does not complete the delivery and does not make dependent work runnable. */
export function receive(mail: Mailbox, input: Data, ctx: Context) {
  fields(input, ["id", "lease", "artifact"]);
  const message = active(mail, input, ctx);
  requireThat(input.artifact === message.artifact, "artifact-mismatch", message.id);
  message.received = { lease: message.lease!.id, artifact: message.artifact, at: ctx.now,
    by: ctx.actor.name };
  return view(mail, message, ctx.now);
}

export function acknowledge(mail: Mailbox, input: Data, ctx: Context) {
  fields(input, ["id", "lease", "artifact", "evidence", "late", "prior"]);
  const late = input.late === true || input.prior === true;
  if (late) {
    return confirm(mail, input, ctx);
  }
  const message = active(mail, input, ctx);
  requireThat(input.artifact === message.artifact, "artifact-mismatch", message.id);
  const evidence = fingerprint(input.evidence);
  requireThat(!message.acceptances.some(item => item.evidence === evidence), "duplicate-acceptance", message.id);
  const acceptance: Acceptance = {
    lease: message.lease!.id,
    operator: message.lease!.operator,
    artifact: message.artifact,
    evidence,
    acknowledgedAt: ctx.now,
    reportedAt: ctx.now,
    submittedBy: ctx.actor.name,
  };
  message.acceptances.push(acceptance);
  message.ack = acceptance;
  delete message.lastError;
  return view(mail, message, ctx.now);
}

/** Submit an acceptance that was made under an earlier lease. It stays tied to
 *  that lease and worker; a newer lease is never silently relabelled as the
 *  worker who accepted the artifact. */
export function confirm(mail: Mailbox, input: Data, ctx: Context) {
  fields(input, ["id", "lease", "artifact", "evidence", "late", "prior", "at"]);
  allow(ctx.actor, ...handlerRoles);
  const message = lookup(mail, id(input.id, "delivery"), "delivery");
  requireThat(mayView(ctx.actor, message), "forbidden-scope", message.id, 403);
  requireThat(input.artifact === message.artifact, "artifact-mismatch", message.id);
  const unresolved = missingAcceptance(mail, message, ctx.now);
  requireThat(!unresolved, "prerequisite-pending", unresolved?.id ?? message.id);
  const prior = message.history.find(lease => lease.id === input.lease)
    ?? (message.lease?.id === input.lease ? message.lease : undefined);
  requireThat(prior, "unknown-lease", "acceptance cites no lease of this delivery");
  const at = input.at === undefined ? prior.until : exactInstant(input.at, ctx.now);
  requireThat(at >= prior.grantedAt && at <= prior.until, "lease-window",
    "acceptance must fall inside the lease it cites");
  const evidence = fingerprint(input.evidence);
  if (message.ack) {
    requireThat(message.ack.lease === prior.id && message.ack.evidence === evidence,
      "already-accepted", message.id);
    return view(mail, message, ctx.now);
  }
  requireThat(!message.acceptances.some(item => item.evidence === evidence), "duplicate-acceptance", message.id);
  const acceptance: Acceptance = {
    lease: prior.id,
    operator: prior.operator,
    artifact: message.artifact,
    evidence,
    acknowledgedAt: at,
    reportedAt: ctx.now,
    submittedBy: ctx.actor.name,
  };
  message.acceptances.push(acceptance);
  message.ack = acceptance;
  delete message.lastError;
  return view(mail, message, ctx.now);
}

export function delay(mail: Mailbox, input: Data, ctx: Context) {
  fields(input, ["id", "lease", "reason"]);
  const message = active(mail, input, ctx);
  const shift = Math.min(message.attempt - 1, 8);
  message.notBefore = ctx.now + 500 * (2 ** shift);
  message.lastError = text(input.reason, "delivery failure");
  delete message.lease;
  return view(mail, message, ctx.now);
}

/** Render the acceptance a sender can collect after a reconnect. */
export function acknowledgement(mail: Mailbox, message: Delivery) {
  return message.ack;
}
