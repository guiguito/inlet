/**
 * Loaded into the API beside the probe for the mail of scripts/support-load.mjs, and for nothing else (`NODE_OPTIONS="--import …"`): it points the
 * adapter of Amazon SES at LOAD_SES_AT, where that script stands for AWS, and asks no DNS. With LOAD_WEBHOOK_AT, `host:port` of the
 * script's receiver of webhooks, the same port of the loopback leads there: a webhook address over plain HTTP may name no other machine.
 * Nothing in the product changes.
 */
import { lookup } from 'node:dns/promises';
import { connect, createServer } from 'node:net';
import { pathToFileURL } from 'node:url';

if (process.env.LOAD_WEBHOOK_AT) {
  const [host, port] = process.env.LOAD_WEBHOOK_AT.split(':');
  createServer((near) => {
    const far = connect(Number(port), host);
    near.on('error', () => far.destroy()).pipe(far).on('error', () => near.destroy()).pipe(near);
  }).listen(Number(port), '127.0.0.1').unref();
}

if (process.env.LOAD_SES_AT) {
  const of = (file) => import(new URL(`./services/email/${file}`, pathToFileURL(process.argv[1])).href);
  const [{ adapters }, { createSesAdapter }, { dnsLookups }] = await Promise.all([of('providers/registry.js'), of('providers/ses.js'), of('domain-inspection.js')]);
  const at = new URL(process.env.LOAD_SES_AT);
  // A number: under a name, the S3 client would put that of the bucket before it.
  at.hostname = (await lookup(at.hostname, { family: 4 })).address;
  adapters.set('ses', createSesAdapter({ endpoint: at.origin }));
  // Nothing listens there, so a lookup fails at once: the names of the script are nobody's.
  dnsLookups.servers = ['127.0.0.1:9'];
}
