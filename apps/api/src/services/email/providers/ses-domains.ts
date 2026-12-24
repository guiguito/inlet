import { setTimeout as sleep } from 'node:timers/promises';
import {
  CreateEmailIdentityCommand,
  DeleteSuppressedDestinationCommand,
  GetEmailIdentityCommand,
  ListEmailIdentitiesCommand,
  ListSuppressedDestinationsCommand,
  PutEmailIdentityMailFromAttributesCommand,
  type GetEmailIdentityResponse,
} from '@aws-sdk/client-sesv2';
import type { DnsRecord, DomainOperations, ProviderDomain, SuppressionOperations } from './contract.js';
import { awsError, isMissing, refusal, type SesClients } from './ses-clients.js';

/** The domains of an SES account (EM-240, EM-241, EM-287) and its suppression list (EM-236). */

/** SES takes one call a second for all it does but sending. */
const BETWEEN_PAGES_MS = 1_100;

type Identity = Pick<GetEmailIdentityResponse, 'VerifiedForSendingStatus' | 'VerificationStatus' | 'VerificationInfo' | 'DkimAttributes' | 'MailFromAttributes'>;

/** Its words for why it did not find a domain verified. */
const WHY: Record<string, string> = {
  HOST_NOT_FOUND: 'SES did not find the DKIM records. Create them as shown, without the domain twice in their name.',
  TYPE_NOT_FOUND: 'SES found the name of the DKIM records, but no record of the type CNAME there.',
  INVALID_VALUE: 'SES found the DKIM records with another value than the one shown.',
  DNS_SERVER_ERROR: 'The DNS server of the domain does not answer SES.',
  SERVICE_ERROR: 'SES had a problem of its own. It tries again by itself.',
};

export function domainOf(name: string, region: string, identity: Identity): ProviderDomain {
  const { VerifiedForSendingStatus: maySend, VerificationStatus: status, VerificationInfo: info, DkimAttributes: dkim = {}, MailFromAttributes: from } = identity;
  const signed = dkim.Status === 'SUCCESS' && dkim.SigningEnabled !== false;
  const records: DnsRecord[] = [];
  // With a key of the team's own there is one selector, whose record they wrote themselves: SES does not repeat it.
  if (dkim.SigningAttributesOrigin !== 'EXTERNAL') {
    for (const token of dkim.Tokens ?? []) {
      // SES names the zone: it is not the same in every region, nor for every domain.
      records.push({ type: 'CNAME', name: `${token}._domainkey.${name}`, value: `${token}.${dkim.SigningHostedZone ?? 'dkim.amazonses.com'}`, purpose: 'DKIM', verified: dkim.Status === 'SUCCESS' });
    }
  }
  const returnPath = from?.MailFromDomain ? { host: from.MailFromDomain, found: from.MailFromDomainStatus === 'SUCCESS', required: from.BehaviorOnMxFailure === 'REJECT_MESSAGE' } : null;
  if (returnPath) {
    records.push({ type: 'MX', name: returnPath.host, value: `feedback-smtp.${region}.amazonses.com`, priority: 10, purpose: 'Return path', role: 'return_path', verified: returnPath.found });
    // SES looks for the MX record alone.
    records.push({ type: 'TXT', name: returnPath.host, value: 'v=spf1 include:amazonses.com ~all', purpose: 'SPF of the return path', role: 'return_path', verified: null });
  }
  const at = (state: ProviderDomain['state'], reason: string | null): ProviderDomain => ({ name, providerId: name, state, reason, records });
  if (maySend) {
    if (!signed) return at('partial', dkim.SigningEnabled === false ? 'SES may send from this domain, but its DKIM signature is switched off there.' : 'SES may send from this domain, but does not find its DKIM records, so messages leave without its signature.');
    if (returnPath && !returnPath.found) {
      const missing = `SES does not find the MX record of the return path ${returnPath.host}${from?.MailFromDomainStatus === 'FAILED' ? ', and has stopped looking: set the return path again once it is there' : ''}.`;
      // EM-287: with the default to fall back to, mail leaves all the same.
      return returnPath.required ? at('partial', `${missing} It is told to refuse messages until then.`) : at('verified', `${missing} Its own is used until then.`);
    }
    return at('verified', null);
  }
  if (status === 'FAILED') return at('failed', `${WHY[info?.ErrorType ?? ''] ?? 'SES did not find the DKIM records.'} It stops looking after three days: create the records, then delete the domain at SES and add it again.`);
  return at('pending', WHY[info?.ErrorType ?? ''] ?? null);
}

export function sesDomains({ ses, region }: SesClients): DomainOperations {
  const read = async (name: string, abortSignal: AbortSignal): Promise<ProviderDomain | null> => {
    try {
      const identity = await ses.send(new GetEmailIdentityCommand({ EmailIdentity: name }), { abortSignal });
      return identity.IdentityType === 'EMAIL_ADDRESS' ? null : domainOf(name, region, identity);
    } catch (error) {
      return isMissing(awsError(error)) ? null : refusal(error);
    }
  };
  return {
    /** Without their records, each of which takes a call: `read` has them. */
    list: async (abortSignal) => {
      const found: ProviderDomain[] = [];
      try {
        for (let NextToken: string | undefined; ; ) {
          const page = await ses.send(new ListEmailIdentitiesCommand({ PageSize: 1_000, NextToken }), { abortSignal });
          for (const { IdentityName: name, IdentityType: type, SendingEnabled: maySend, VerificationStatus: status } of page.EmailIdentities ?? []) {
            if (type === 'EMAIL_ADDRESS' || !name) continue;
            found.push({ name, providerId: name, state: maySend ? 'verified' : status === 'FAILED' ? 'failed' : 'pending', reason: null, records: [] });
          }
          NextToken = page.NextToken;
          if (!NextToken) return found;
          await sleep(BETWEEN_PAGES_MS, undefined, { signal: abortSignal });
        }
      } catch (error) {
        return refusal(error);
      }
    },
    create: async (name, abortSignal) => {
      try {
        const made = await ses.send(new CreateEmailIdentityCommand({ EmailIdentity: name, DkimSigningAttributes: { NextSigningKeyLength: 'RSA_2048_BIT' } }), { abortSignal });
        return domainOf(name, region, { VerifiedForSendingStatus: made.VerifiedForSendingStatus, DkimAttributes: made.DkimAttributes });
      } catch (error) {
        // It is in the account already: brought in as it is (EM-240).
        const known = awsError(error).name === 'AlreadyExistsException' ? await read(name, abortSignal) : null;
        return known ?? refusal(error);
      }
    },
    read: ({ name }, abortSignal) => read(name, abortSignal),
    // SES looks by itself, and has no call that makes it look.
    verify: ({ name }, abortSignal) => read(name, abortSignal),
    setReturnPath: async ({ name }, host, abortSignal) => {
      await ses.send(new PutEmailIdentityMailFromAttributesCommand({ EmailIdentity: name, ...(host === null ? {} : { MailFromDomain: host }), BehaviorOnMxFailure: 'USE_DEFAULT_VALUE' }), { abortSignal }).catch(refusal);
      return read(name, abortSignal);
    },
  };
}

export function sesSuppressions({ ses }: SesClients): SuppressionOperations {
  return {
    list: async function* (abortSignal, since) {
      for (let NextToken: string | undefined; ; ) {
        const page = await ses.send(new ListSuppressedDestinationsCommand({ PageSize: 1_000, NextToken, ...(since ? { StartDate: since } : {}) }), { abortSignal }).catch(refusal);
        yield (page.SuppressedDestinationSummaries ?? []).flatMap(({ EmailAddress: address, Reason: reason, LastUpdateTime: enteredAt }) =>
          address ? [{ address, reason: reason === 'BOUNCE' ? ('hard_bounce' as const) : reason === 'COMPLAINT' ? ('complaint' as const) : null, enteredAt: enteredAt ?? null }] : [],
        );
        NextToken = page.NextToken;
        if (!NextToken) return;
        await sleep(BETWEEN_PAGES_MS, undefined, { signal: abortSignal });
      }
    },
    remove: async (address, abortSignal) => {
      await ses.send(new DeleteSuppressedDestinationCommand({ EmailAddress: address }), { abortSignal }).catch((error: unknown) => (isMissing(awsError(error)) ? undefined : refusal(error)));
    },
  };
}
