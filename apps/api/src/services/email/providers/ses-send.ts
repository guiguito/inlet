import { SendEmailCommand, type SendEmailCommandInput } from '@aws-sdk/client-sesv2';
import type { OutgoingMessage, Outcome } from './contract.js';
import { headerText, mailbox } from './headers.js';
import { awsError, BAD_CREDENTIAL, deniedAction, isBadCredential, isDenied, NOT_WRITTEN, type SesClients } from './ses-clients.js';

/** `SendEmail` and what its answer means (EM-281, EM-288). */

/** Its events carry it back (EM-213). */
export const REFERENCE_TAG = 'inlet-message';
export const OVERRIDE_ACTION = 'ses:ApplyTrackingConfigurationOverrides';
/** The code of a pause for want of it. */
export const OVERRIDE_REFUSED = 'tracking_override_refused';

/** AWS takes 78 characters: without its parameters, and as plain bytes if that is still too long. */
const contentType = (type: string): string => [type, type.split(';')[0]!.trim()].find((one) => one.length <= 78) ?? 'application/octet-stream';

/** Simple content: SES assembles the message, encodes the subject, and signs it. No list management, which would replace our headers. */
export const requestOf = (message: OutgoingMessage, configurationSet: string | null, trackingOff: boolean): SendEmailCommandInput => ({
  FromEmailAddress: mailbox(message.from.name, message.from.address),
  Destination: { ToAddresses: [mailbox(message.to.name, message.to.address)] },
  ...(message.replyTo === null ? {} : { ReplyToAddresses: [message.replyTo] }),
  Content: {
    Simple: {
      Subject: { Data: message.subject, Charset: 'UTF-8' },
      Body: { Text: { Data: message.text, Charset: 'UTF-8' }, ...(message.html === null ? {} : { Html: { Data: message.html, Charset: 'UTF-8' } }) },
      ...(message.headers.length === 0 ? {} : { Headers: message.headers.map(({ name, value }) => ({ Name: name, Value: headerText(value) })) }),
      ...(message.attachments.length === 0
        ? {}
        : { Attachments: message.attachments.map((file) => ({ FileName: file.filename, ContentType: contentType(file.contentType), RawContent: file.content, ContentDisposition: 'ATTACHMENT' as const, ContentTransferEncoding: 'BASE64' as const })) }),
    },
  },
  EmailTags: [{ Name: REFERENCE_TAG, Value: message.reference }],
  ...(configurationSet === null ? {} : { ConfigurationSetName: configurationSet }),
  ...(trackingOff ? { ConfigurationOverrides: { Tracking: { OpenTrackingEnabled: 'DISABLED' as const, ClickTrackingEnabled: 'DISABLED' as const } } } : {}),
});

/** A quota of any 24 hours frees up little by little, and a check, every quarter of an hour, says how much. */
const QUOTA_AGAIN_MS = 15 * 60_000;
const pause = (scope: 'connection' | 'domain', code: string, diagnostic: string, until: Date | null = null): Outcome => ({ outcome: 'pause', scope, code, diagnostic, until });

/** EM-288. */
export function outcomeOf(error: unknown, message: Pick<OutgoingMessage, 'from' | 'to'>): Outcome {
  const aws = awsError(error);
  const words = aws.message || aws.name;
  // No answer. The credential of the server's own identity is looked for before anything is written.
  if ((error as { [NOT_WRITTEN]?: true })[NOT_WRITTEN] || (aws.status === null && aws.name === 'CredentialsProviderError')) return { outcome: 'retry', unreachable: true, diagnostic: `Amazon SES could not be reached: ${words}` };
  if (aws.status === null || aws.status >= 500 || aws.status < 400 || aws.status === 408 || /^Request(Timeout|Aborted)/.test(aws.name)) return { outcome: 'unknown', diagnostic: words };
  // Refused, by whom or why is not known: it says nothing of the message, nor of the key.
  if (aws.foreign) return { outcome: 'retry', diagnostic: words };

  if (/daily (message|sending) quota exceeded/i.test(words)) return pause('connection', 'quota_used', 'The messages of any 24 hours of this AWS account are used up. Messages wait until some of them are more than a day old.', new Date(Date.now() + QUOTA_AGAIN_MS));
  if (aws.status === 429 || /^(TooManyRequests|Throttling|ThrottledException|LimitExceeded|RequestLimitExceeded|SlowDown)/.test(aws.name)) return { outcome: 'retry', afterMs: 1_000, diagnostic: words };
  if (isBadCredential(aws)) return pause('connection', 'credential_refused', BAD_CREDENTIAL);
  // Tracking then has to be off by the account's own settings, which a check reads: it runs as soon as this pause ends.
  if (isDenied(aws) && deniedAction(aws) === OVERRIDE_ACTION) return pause('connection', OVERRIDE_REFUSED, `The credential may not use ${OVERRIDE_ACTION} any more. The connection is checked again in a minute, and then goes on without it.`, new Date(Date.now() + 60_000));
  if (isDenied(aws)) return pause('connection', 'access_denied', `The credential may not use ${deniedAction(aws) ?? 'ses:SendEmail'}. ${words}`);
  if (aws.name === 'AccountSuspendedException') return pause('connection', 'account_suspended', words);
  if (/SendingPaused/.test(aws.name) || /(account|sending) (is |has been )?paused|sending has been disabled/i.test(words)) return pause('connection', 'sending_paused', words);
  if (aws.name === 'NotFoundException') return pause('connection', 'configuration_set_missing', `${words} Set up events again, or correct the settings of the connection.`);
  if (/^MailFromDomainNotVerified/.test(aws.name)) return pause('domain', 'return_path_unverified', words);
  if (/address is not verified/i.test(words)) {
    // It names whoever failed: the sender, or in the sandbox the recipient. A long list ends in an ellipsis.
    const named: string[] = (words.split(/failed the check/i)[1] ?? '').toLowerCase().match(/[^\s<>,":]+@[^\s<>,"]+/g) ?? [];
    const recipientOnly = named.includes(message.to.address.toLowerCase()) && !named.includes(message.from.address.toLowerCase());
    return recipientOnly ? { outcome: 'rejected', diagnostic: `The AWS account is in the sandbox, which writes to verified addresses only. Verify this one under Identities in the SES console, or ask for production access. ${words}` } : pause('domain', 'domain_not_verified', words);
  }
  return { outcome: 'rejected', diagnostic: words };
}

export async function sendOne(clients: SesClients, message: OutgoingMessage, options: { configurationSet: string | null; trackingOff: boolean; signal: AbortSignal }): Promise<Outcome> {
  try {
    const { MessageId } = await clients.sending.send(new SendEmailCommand(requestOf(message, options.configurationSet, options.trackingOff)), { abortSignal: options.signal });
    return { outcome: 'accepted', providerMessageId: MessageId ?? null };
  } catch (error) {
    return outcomeOf(error, message);
  }
}
