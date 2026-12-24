import { deliveryTimings } from '../../src/services/email/delivery-timings.js';
import { adapters } from '../../src/services/email/providers/registry.js';
import { createResendAdapter } from '../../src/services/email/providers/resend.js';
import { createSesAdapter } from '../../src/services/email/providers/ses.js';
import { KILL_TIMINGS } from './kill-adapter.js';

/** Loaded before `src/server.ts` by a test that starts the whole server: the real adapters, led to local fakes, and times a test can wait for. */
adapters.set('ses', createSesAdapter({ endpoint: process.env.INLET_TEST_SES_ENDPOINT! }));
adapters.set('resend', createResendAdapter({ origin: process.env.INLET_TEST_RESEND_ORIGIN! }));
Object.assign(deliveryTimings, KILL_TIMINGS);
