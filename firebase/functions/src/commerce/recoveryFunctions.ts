/**
 * Admin and scheduled entry points for money that went wrong after the
 * fact: refunds that ran out of retries (refundRetry.ts), chargebacks
 * (disputes.ts), payments stuck after the customer paid and seat counters
 * that drifted from the bookings (moneyChecks.ts).
 */
import { callable, obj, oneOf, optStr, requestId, str } from "../platform/callable";
import { requireAdmin } from "../platform/auth";
import { SECRET_NAMES, type SecretName } from "../platform/security";
import { executeRefund } from "./refundCore";
import { recoverRefund as recoverRefundSvc } from "./refundRetry";
import { decideDispute as decideDisputeSvc } from "./disputes";
import { executeTripRefund } from "../trips/bookings";
import { tripRefundRef } from "../trips/refs";

const RZP: SecretName[] = [SECRET_NAMES.razorpayKeyId, SECRET_NAMES.razorpayKeySecret];

/** Admin: re-send, or record as paid by hand, a refund that is needs-attention or failed. */
export const recoverRefund = callable(
  async (data, context) => {
    const admin = requireAdmin(context, "refunds.recover");
    const d = obj(data);
    const action = oneOf(d.action, "action", ["resend", "settle"] as const);
    return recoverRefundSvc(
      admin,
      {
        requestId: requestId(d.requestId),
        kind: oneOf(d.kind, "kind", ["event", "trip"] as const),
        refundId: str(d.refundId, "refundId", 4, 150),
        action,
        note: str(d.note, "Note", 3, 500),
        reference: action === "settle" ? str(d.reference, "Reference", 4, 80) : optStr(d.reference, "Reference", 80),
      },
      {
        tripRefundRef,
        send: (kind, id) => (kind === "event" ? executeRefund(id) : executeTripRefund(id)),
      }
    );
  },
  { secrets: RZP }
);

/** Admin: after a lost chargeback, recover it from the organizer, cancel the booking too, or absorb it. */
export const decideDispute = callable(async (data, context) => {
  const admin = requireAdmin(context, "disputes.decide");
  const d = obj(data);
  return decideDisputeSvc(admin, {
    requestId: requestId(d.requestId),
    disputeId: str(d.disputeId, "disputeId", 4, 150),
    action: oneOf(d.action, "action", ["recover", "cancel", "absorb"] as const),
    note: str(d.note, "Note", 3, 500),
  });
});
