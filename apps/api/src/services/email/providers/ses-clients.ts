import http from 'node:http';
import https from 'node:https';
import { S3Client } from '@aws-sdk/client-s3';
import { SESClient } from '@aws-sdk/client-ses';
import { SESv2Client, type SESv2ClientConfig } from '@aws-sdk/client-sesv2';
import { SNSClient } from '@aws-sdk/client-sns';
import { SQSClient } from '@aws-sdk/client-sqs';
import { ProviderRefusal, type ProviderAccount } from './contract.js';

/**
 * The AWS APIs the SES adapter calls (EM-207, EM-280). Each client is told everything it would
 * otherwise look for in the environment and in `~/.aws`: neither may redirect a call or fill in a key.
 */

/** The commercial and GovCloud regions, whose hosts end in `amazonaws.com`. SES is in no other. */
export const REGION = '(?!cn-)[a-z]{2}(?:-gov)?-[a-z]{4,10}-[1-9]';
export const QUEUE_URL = 'https://sqs\\.([a-z0-9-]+)\\.amazonaws\\.com/([0-9]{12})/([A-Za-z0-9_-]{1,80})';
const exactly = (pattern: string) => new RegExp(`^(?:${pattern})$`);

/** Region, account and name of a queue, from its address. */
export function readQueueUrl(url: unknown): { url: string; region: string; accountId: string; name: string } | null {
  const [, region, accountId, name] = (typeof url === 'string' && exactly(QUEUE_URL).exec(url)) || [];
  return region && accountId && name ? { url: url as string, region, accountId, name } : null;
}

type Service = 'email' | 'sqs' | 'sns' | 's3';
type Credentials = { accessKeyId: string; secretAccessKey: string };
export type SesOptions = {
  /** For tests, which run a fake of these APIs: in place of all their hosts. Never read from a setting. */
  endpoint?: string;
};

/** `credentials` null: the identity of this server, which the SDK finds as any AWS tool does. The host stays ours. */
export const clientConfig = (service: Service, region: string, credentials: Credentials | null, options: SesOptions = {}) => ({
  region,
  endpoint: options.endpoint ?? `https://${service}.${region}.amazonaws.com`,
  ...(credentials ? { credentials } : {}),
  useFipsEndpoint: false,
  useDualstackEndpoint: false,
  defaultsMode: 'standard' as const,
  retryMode: 'standard',
  // Configuration calls and reads, which do no harm twice: SES takes one a second, and says so to the second one.
  maxAttempts: 3,
  authSchemePreference: [],
  userAgentAppId: '',
});

export type SesClients = {
  region: string;
  /** For `SendEmail`, once: no library repeats a call Inlet does not know of (EM-225). */
  sending: SESv2Client;
  ses: SESv2Client;
  sqs: SQSClient;
  sns: SNSClient;
  /** The first version of the API of SES, for receipt rules: the second has none. */
  rules: SESClient;
  s3: S3Client;
  close: () => void;
};

export function openClients({ settings, credential }: ProviderAccount, ambientAllowed: boolean, options: SesOptions): SesClients {
  const { region, ambient } = settings;
  // Looked at again here: it is what the hosts are made of.
  if (typeof region !== 'string' || !exactly(REGION).test(region)) throw new ProviderRefusal('This is not the name of an AWS region.');
  const { accessKeyId = '', secretAccessKey = '' } = credential;
  // EM-280: the operator's choice, which also ends what was set up while it was allowed.
  if (ambient === true && !ambientAllowed) throw new ProviderRefusal('The operator of this deployment no longer allows its own AWS identity (INLET_EMAIL_AWS_AMBIENT). Enter an access key.');
  if (ambient !== true && (accessKeyId === '' || secretAccessKey === '')) throw new ProviderRefusal('An access key ID and its secret are needed.');
  const config = (service: Service) => clientConfig(service, region, ambient === true ? null : { accessKeyId, secretAccessKey }, options);
  const once = new OnceHandler();
  const clients = {
    sending: new SESv2Client({ ...config('email'), maxAttempts: 1, requestHandler: once as unknown as NonNullable<SESv2ClientConfig['requestHandler']> }),
    ses: new SESv2Client(config('email')),
    // Without this the SDK calls the host in the queue's address.
    sqs: new SQSClient({ ...config('sqs'), useQueueUrlAsEndpoint: false }),
    sns: new SNSClient(config('sns')),
    // One call a second for all of it, and a set-up makes one for each domain: it waits longer than the others.
    rules: new SESClient({ ...config('email'), maxAttempts: 8 }),
    // The rest of what it would look for in the environment.
    s3: new S3Client({ ...config('s3'), useArnRegion: false, disableS3ExpressSessionAuth: true, sigv4aSigningRegionSet: [region], requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' }),
  };
  return { region, ...clients, close: () => Object.values(clients).forEach((client) => client.destroy()) };
}

// --- One request, and whether it was written ------------------------------------------

type HandledRequest = { protocol: string; hostname: string; port?: number; method: string; path: string; headers: Record<string, string>; body?: string | Uint8Array };

/** What `OnceHandler` marks an error with when nothing had been written (EM-211). */
export const NOT_WRITTEN = Symbol('the request was never written');

/**
 * Sends one HTTP request, and knows of one that failed whether any of it was written: Node writes nothing before
 * the connection is there and its TLS handshake done. The SDK's own handler does not tell, and a
 * time-out while connecting would leave a message in doubt that surely never left (EM-211, EM-224).
 */
export class OnceHandler {
  // A connection left alone for longer may be closed at the other end just as it is used again, which leaves the message in doubt.
  private readonly agents = { 'http:': new http.Agent({ keepAlive: true, timeout: 5_000 }), 'https:': new https.Agent({ keepAlive: true, timeout: 5_000 }) };

  handle(request: HandledRequest, { abortSignal }: { abortSignal?: AbortSignal } = {}): Promise<{ response: { statusCode: number; reason: string; headers: Record<string, string>; body: http.IncomingMessage } }> {
    return new Promise((resolve, reject) => {
      const secure = request.protocol === 'https:';
      let written = false;
      const fail = (error: unknown) => reject(written ? error : Object.assign(error instanceof Error ? error : new Error(String(error)), { [NOT_WRITTEN]: true }));
      const call = (secure ? https : http).request(
        { host: request.hostname, port: request.port, method: request.method, path: request.path, headers: request.headers, agent: this.agents[secure ? 'https:' : 'http:'] },
        (body) => {
          const headers = Object.fromEntries(Object.entries(body.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(',') : (value ?? '')]));
          resolve({ response: { statusCode: body.statusCode ?? 0, reason: body.statusMessage ?? '', headers, body } });
        },
      );
      call.once('socket', (socket) => {
        // One that is connected may be written to at once. In doubt, it was: a message that left is never sent again.
        if (call.reusedSocket || !socket.connecting) written = true;
        else socket.once(secure ? 'secureConnect' : 'connect', () => (written = true));
      });
      call.on('error', fail);
      const stop = () => call.destroy(Object.assign(new Error('Amazon SES did not answer in time.'), { name: 'TimeoutError' }));
      if (abortSignal?.aborted) stop();
      else {
        abortSignal?.addEventListener('abort', stop, { once: true });
        call.once('close', () => abortSignal?.removeEventListener('abort', stop));
      }
      call.end(request.body);
    });
  }

  /**
   * A client closes when a setting changes. `agent.destroy()` would cut the calls under way as well, and put their messages in
   * doubt: they end by themselves, and connections left alone close after five seconds.
   */
  destroy(): void {}
}

// --- What a refusal says ----------------------------------------------------------------

export type AwsError = { name: string; message: string; status: number | null; /** An HTTP answer that is none of AWS's: the page of a proxy, or one cut short. */ foreign: boolean };
export const awsError = (error: unknown): AwsError => {
  const { name = 'Error', message = '', $metadata, $fault } = error as { name?: string; message?: string; $metadata?: { httpStatusCode?: number }; $fault?: string };
  const status = $metadata?.httpStatusCode ?? null;
  // The SDK gives `$fault` to what it could read as an error of the service, and AWS names each of its own.
  const foreign = status !== null && ($fault === undefined || name === 'UnknownError');
  return { name, message: foreign ? `Something answered ${status} in place of AWS, or its answer was cut short.` : message, status, foreign };
};

/** The permission a refusal names, such as `ses:SendEmail`. */
export const deniedAction = ({ message }: AwsError): string | null => /not authorized to perform:? ['"`]?([a-z]+:[A-Za-z*]+)/i.exec(message)?.[1] ?? null;
const DENIED = /^(AccessDenied(Exception)?|AuthorizationError(Exception)?|NotAuthorized|UnauthorizedOperation)$/;
export const isDenied = (error: AwsError): boolean => DENIED.test(error.name);
/** The key is unknown, disabled, expired, or its secret is wrong; or the clock of this server is. */
export const isBadCredential = ({ name, status, foreign }: AwsError): boolean =>
  status === 403 && !foreign && !DENIED.test(name) ? true : /^(UnrecognizedClient|InvalidClientTokenId|InvalidSignature|SignatureDoesNotMatch|IncompleteSignature|ExpiredToken|RequestExpired|MissingAuthenticationToken|InvalidAccessKeyId|OptInRequired)(Exception)?$/.test(name);
export const isMissing = ({ name, status, foreign }: AwsError): boolean => (status === 404 && !foreign) || /(NotFound|DoesNotExist|NonExistentQueue)(Exception)?$/.test(name);

export const BAD_CREDENTIAL = 'AWS refuses this access key: it is unknown, disabled or expired, its secret is wrong, or the clock of this server is. Enter the key again.';

/** For what an Admin asked for: AWS's words, and the permission that is missing. Anything that is no answer of AWS is thrown on. */
export function refusal(error: unknown): never {
  const aws = awsError(error);
  if (isBadCredential(aws)) throw new ProviderRefusal(BAD_CREDENTIAL);
  if (isDenied(aws)) throw new ProviderRefusal(`The credential may not use ${deniedAction(aws) ?? 'this operation'}. ${aws.message}`, true);
  if (aws.status !== null && aws.status < 500) throw new ProviderRefusal(aws.message || aws.name);
  throw error;
}
