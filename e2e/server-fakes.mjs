/**
 * Loaded into the server under test before its own code (`node --import`), by scripts/e2e-server.mjs and nothing else: no setting
 * of a deployment leads here. It points the adapters of the mail providers, the DNS questions and the check of a link domain at
 * fixed local ports, where a test may start a fake. While none listens there, the provider or the resolver is simply not reachable.
 */
import { E2E } from './env.ts';
import { dnsLookups } from '../apps/api/dist/services/email/domain-inspection.js';
import { linkDomainChecks } from '../apps/api/dist/services/email/link-domain.js';
import { adapters } from '../apps/api/dist/services/email/providers/registry.js';
import { createResendAdapter } from '../apps/api/dist/services/email/providers/resend.js';
import { createSesAdapter } from '../apps/api/dist/services/email/providers/ses.js';

const local = (port) => `http://127.0.0.1:${port}`;
adapters.set('ses', createSesAdapter({ endpoint: local(E2E.sesPort) }));
adapters.set('resend', createResendAdapter({ origin: local(E2E.resendPort) }));
dnsLookups.servers = [`127.0.0.1:${E2E.dnsPort}`];
linkDomainChecks.originOf = () => local(E2E.linkDomainPort);
