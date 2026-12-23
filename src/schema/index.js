import { userSchema } from "./user.schema.js";
import { organizationSchema } from "./organization.schema.js";
import { campaignSchema } from "./campaign.schema.js";
import { mailSchema } from "./mail.schema.js";
import { conversationSchema } from "./conversation.schema.js";
import { messageSchema } from "./message.schema.js";
import { auditSchema } from "./audit.schema.js";
import { influencerSchema } from "./influencer.schema.js";
import { myInfluencerSchema } from "./my-influencer.schema.js";
import { contactSchema } from "./contact.schema.js";
import { campaignRecipientSchema } from "./campaign-recipient.schema.js";
import { emailEventSchema } from "./email-event.schema.js";
import { emailTrackingLinkSchema } from "./email-tracking-link.schema.js";
import { collaborationSchema } from "./collaboration.schema.js";
import { collaborationMessageSchema } from "./collaboration-message.schema.js";
import { leadSchema } from "./lead.schema.js";
import { leadEventSchema } from "./lead-event.schema.js";
import { callbackSchema } from "./callback.schema.js";
import { suppressionSchema } from "./suppression.schema.js";
import { aseExecutionSchema } from "./ase-execution.schema.js";
import { callSchema } from "./call.schema.js";
import { telephonyWebhookEventSchema } from "./telephony-webhook-event.schema.js";
import { senderAccountSchema } from "./sender-account.schema.js";
import { emailDeliverySchema } from "./email-delivery.schema.js";
import { followUpSequenceSchema, followUpEnrollmentSchema, followUpTaskSchema, followUpAutomationSchema } from "./follow-up.schema.js";
import { salesPlaybookSchema } from "./sales-playbook.schema.js";
import { aseApprovalSchema } from "./ase-approval.schema.js";
import { consentEventSchema } from "./consent-event.schema.js";
import { orgInviteSchema } from "./org-invite.schema.js";
import { leadImportJobSchema } from "./lead-import-job.schema.js";
import { aseCadencePolicySchema, aseCadenceEnrollmentSchema, aseCadenceStepSchema } from "./ase-cadence.schema.js";
import { inboundEmailSchema, emailReplyDraftSchema } from "./inbound-email.schema.js";
import { salesMeetingSchema } from "./sales-meeting.schema.js";
import { crmConnectionSchema } from "./crm-connection.schema.js";
import {
    prospectingProfileSchema,
    prospectingCampaignSchema,
    discoveredCompanySchema,
    companySignalSchema,
    discoveredContactSchema,
    prospectQualificationSchema,
    prospectingJobSchema,
    prospectingImportLogSchema,
    prospectingProviderConfigSchema,
    prospectingSchemas,
} from "./prospecting.schema.js";

export const schemas = [
    organizationSchema,
    userSchema,
    campaignSchema,
    mailSchema,
    conversationSchema,
    messageSchema,
    auditSchema,
    influencerSchema,
    myInfluencerSchema,
    contactSchema,
    campaignRecipientSchema,
    emailEventSchema,
    emailTrackingLinkSchema,
    collaborationSchema,
    collaborationMessageSchema,
    leadSchema,
    leadEventSchema,
    callbackSchema,
    suppressionSchema,
    aseExecutionSchema,
    callSchema,
    telephonyWebhookEventSchema,
    senderAccountSchema,
    emailDeliverySchema,
    followUpSequenceSchema,
    followUpEnrollmentSchema,
    followUpTaskSchema,
    followUpAutomationSchema,
    salesPlaybookSchema,
    aseApprovalSchema,
    consentEventSchema,
    orgInviteSchema,
    leadImportJobSchema,
    aseCadencePolicySchema,
    aseCadenceEnrollmentSchema,
    aseCadenceStepSchema,
    inboundEmailSchema,
    emailReplyDraftSchema,
    salesMeetingSchema,
    crmConnectionSchema,
    ...prospectingSchemas,
];

export const tableStatements = schemas.map((schema) => schema.createTable);

export {
    organizationSchema,
    userSchema,
    campaignSchema,
    mailSchema,
    leadSchema,
    leadEventSchema,
    callbackSchema,
    suppressionSchema,
    aseExecutionSchema,
    callSchema,
    telephonyWebhookEventSchema,
    senderAccountSchema,
    emailDeliverySchema,
    followUpSequenceSchema,
    followUpEnrollmentSchema,
    followUpTaskSchema,
    followUpAutomationSchema,
    salesPlaybookSchema,
    aseApprovalSchema,
    consentEventSchema,
    orgInviteSchema,
    leadImportJobSchema,
    aseCadencePolicySchema,
    aseCadenceEnrollmentSchema,
    aseCadenceStepSchema,
    inboundEmailSchema,
    emailReplyDraftSchema,
    salesMeetingSchema,
    crmConnectionSchema,
    prospectingProfileSchema,
    prospectingCampaignSchema,
    discoveredCompanySchema,
    companySignalSchema,
    discoveredContactSchema,
    prospectQualificationSchema,
    prospectingJobSchema,
    prospectingImportLogSchema,
    prospectingProviderConfigSchema,
};
