import { requireCustomerAction, requirePhoneUser } from "../platform/actors";
import { callable } from "../platform/callable";
import { SECRET_NAMES } from "../platform/security";
import {
  parseCode,
  parseInviteStaff,
  parseOrganizerApplication,
  parseOrgOnly,
  parseReissueStaffCode,
  parseRevokeStaff,
  parseUpdateProfile,
  parseUpdateStaff,
} from "./model";
import { redeemOrganizerCode as redeemOrganizerCodeService, submitOrganizerApplication as submitOrganizerApplicationService } from "./organizer";
import { deleteMyAccount as deleteMyAccountService } from "./deletion";
import { exportMyData as exportMyDataService } from "./dataExport";
import { attachKycDocument as attachKycDocumentService, openKycDocumentCommand, parseAttachKyc } from "./kycDocuments";
import { requireAdmin } from "../platform/auth";
import { myAccess as myAccessService, updateMyProfile as updateMyProfileService } from "./profile";
import * as staff from "./staff";

/** Callables that hash or mint access codes need the pepper bound. */
const codes = { secrets: [SECRET_NAMES.codePepper] };

export const updateMyProfile = callable((data, context) => updateMyProfileService(parseUpdateProfile(data), requirePhoneUser(context)));

export const deleteMyAccount = callable((_data, context) => deleteMyAccountService(requirePhoneUser(context)));

/** "Download my data": everything Chozo keeps about the caller, as JSON (DPDP right to access). */
export const exportMyData = callable((_data, context) => exportMyDataService(requirePhoneUser(context)));

export const myAccess = callable((_data, context) => myAccessService(requirePhoneUser(context)));

export const submitOrganizerApplication = callable(async (data, context) => {
  const actor = await requireCustomerAction(context);
  return submitOrganizerApplicationService(parseOrganizerApplication(data), actor);
});

export const redeemOrganizerCode = callable(
  (data, context) => redeemOrganizerCodeService(parseCode(data), requirePhoneUser(context)),
  codes
);

export const inviteStaff = callable((data, context) => staff.inviteStaff(parseInviteStaff(data), requirePhoneUser(context)), codes);

export const listStaff = callable((data, context) => staff.listStaff(parseOrgOnly(data), requirePhoneUser(context)));

export const redeemStaffCode = callable((data, context) => staff.redeemStaffCode(parseCode(data), requirePhoneUser(context)), codes);

export const updateStaff = callable((data, context) => staff.updateStaff(parseUpdateStaff(data), requirePhoneUser(context)));

export const revokeStaff = callable((data, context) => staff.revokeStaff(parseRevokeStaff(data), requirePhoneUser(context)));

export const reissueStaffCode = callable(
  (data, context) => staff.reissueStaffCode(parseReissueStaffCode(data), requirePhoneUser(context)),
  codes
);

/** Records an uploaded verification document (kyc/{uid}/…) on the applicant's KYC file. */
export const attachKycDocument = callable((data, context) => attachKycDocumentService(parseAttachKyc(data), requirePhoneUser(context)));

/** Console: opens one KYC document for 5 minutes (audited; storage.rules checks the grant). */
export const openKycDocument = callable(async (data, context) =>
  openKycDocumentCommand(await requireAdmin(context, "view verification documents"), data)
);
