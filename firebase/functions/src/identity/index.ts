// Identity callables (docs/API_CONTRACT.md → Identity). Chozo callables run
// in asia-south1 via platform/callable.ts.
export {
  updateMyProfile,
  deleteMyAccount,
  exportMyData,
  myAccess,
  submitOrganizerApplication,
  attachKycDocument,
  redeemOrganizerCode,
  inviteStaff,
  listStaff,
  redeemStaffCode,
  updateStaff,
  revokeStaff,
  reissueStaffCode,
} from "./callables";

// Console callable (us-central1, admin claims). Lives with governance but is
// exported here because src/index.ts re-exports this module wholesale.
export { reissueOrganizerCode } from "../governance/callables";

// Push delivery for in-app notifications (best-effort; inbox is the truth).
export { registerPushToken, unregisterPushToken, deliverNotifications, setNotificationPreferences } from "./push";

// Moving an organizer to a new owner: two admins + a 48-hour objection window.
export {
  proposeOwnerTransfer_ as proposeOwnerTransfer,
  approveOwnerTransfer_ as approveOwnerTransfer,
  cancelOwnerTransfer_ as cancelOwnerTransfer,
  objectOwnerTransfer_ as objectOwnerTransfer,
  myOwnerMoves_ as myOwnerMoves,
  completeOwnerTransfersJob as completeOwnerTransfers,
} from "./ownerTransfer";
