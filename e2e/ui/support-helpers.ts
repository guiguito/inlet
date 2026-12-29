import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { E2E } from '../env';

/** What the tests of the support interface share: a database, people who write from an application, members, and what makes a screen unreadable. */

export async function signIn(page: Page) {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(E2E.adminEmail);
  await page.getByLabel('Password').fill(E2E.adminPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
}

export async function seed(request: APIRequestContext, label: string) {
  await request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } });
  const projectId = (await (await request.post('/v1/projects', { data: { name: `Support ${label} ${Date.now()}` } })).json()).id as string;
  const databaseId = (await (await request.post(`/v1/projects/${projectId}/support-databases`, { data: { name: 'Mobile support' } })).json()).id as string;
  const key = async (type: 'publishable' | 'secret') => (await (await request.post(`/v1/projects/${projectId}/credentials`, { data: { type, label: `${type} key` } })).json()).secret as string;
  return { projectId, databaseId, base: `/v1/support-databases/${databaseId}`, publishable: await key('publishable'), secret: await key('secret') };
}
export type Seeded = Awaited<ReturnType<typeof seed>>;

/** Somebody writes from their application, signed in when `userId` is given. */
export async function write(browser: Browser, s: Seeded, text: string, userId?: string) {
  const app = await browser.newContext({ baseURL: E2E.baseUrl });
  try {
    const token = userId && ((await (await app.request.post(`/v1/projects/${s.projectId}/user-tokens`, { headers: { authorization: `Bearer ${s.secret}` }, data: { userId, name: 'Ana Ruiz' } })).json()).token as string);
    const opened = await app.request.post(`${s.base}/client/conversations`, { headers: { authorization: `Bearer ${s.publishable}`, ...(token ? { 'inlet-user-token': token } : {}) }, data: { messageId: randomUUID(), text } });
    expect(opened.status(), await opened.text()).toBe(201);
    return (await opened.json()).conversation as { id: string; number: number };
  } finally {
    await app.close();
  }
}

/** Somebody of the team with this role, signed in. */
export async function memberPage(browser: Browser, request: APIRequestContext, s: Seeded, role: 'viewer' | 'creator' | 'admin', displayName?: string) {
  const { token } = (await (await request.post(`${s.base}/invitations`, { data: { role } })).json()) as { token: string };
  const context = await browser.newContext({ baseURL: E2E.baseUrl });
  const redeemed = await context.request.post(`/v1/invitations/${token}/redeem`, { data: { email: `support-${role}-${Date.now()}@example.com`, password: 'a-long-enough-password', ...(displayName ? { displayName } : {}) } });
  expect(redeemed.status()).toBe(200);
  return context.newPage();
}

/** Colours that are still on their way to those of the other theme are measured as neither. */
export const still = (page: Page) => page.waitForFunction(() => document.getAnimations().every((one) => one.playState !== 'running' || one.effect?.getComputedTiming().iterations === Infinity));

/** In the page: what is wider than the screen, and every text under 4.5:1 on what is behind it. What is disabled or decorative is exempt (WCAG 1.4.3). */
export function unreadable(): string[] {
  const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
  const rgba = (color: string) => {
    canvas.clearRect(0, 0, 1, 1);
    canvas.fillStyle = color;
    canvas.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
    return [r!, g!, b!, a! / 255] as const;
  };
  const over = (top: readonly number[], under: readonly number[]) => [0, 1, 2].map((i) => top[i]! * top[3]! + under[i]! * (1 - top[3]!));
  const behind = (element: Element | null): number[] => {
    if (!element) return [255, 255, 255];
    const color = rgba(getComputedStyle(element).backgroundColor);
    return color[3] === 1 ? [...color] : over(color, behind(element.parentElement));
  };
  const light = (color: readonly number[]) => [0.2126, 0.7152, 0.0722].reduce((sum, share, i) => sum + share * (color[i]! / 255 <= 0.04045 ? color[i]! / 255 / 12.92 : ((color[i]! / 255 + 0.055) / 1.055) ** 2.4), 0);
  const found = document.documentElement.scrollWidth > document.documentElement.clientWidth ? ['scrolls sideways'] : [];
  for (const element of document.querySelectorAll('body *')) {
    const own = [...element.childNodes].some((node) => node.nodeType === 3 && node.textContent!.trim());
    if (!own || element.closest('option, [aria-hidden="true"], :disabled, [data-disabled], .sr-only, script, style') || !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const back = behind(element);
    const [a, b] = [light(over(rgba(getComputedStyle(element).color), back)), light(back)];
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (ratio < 4.5) found.push(`${ratio.toFixed(2)}: ${element.textContent!.trim().slice(0, 50)}`);
  }
  return found;
}

/** Somebody at their application: signed in under `userId`, or known by their device alone. What they gave stands in `opening`. */
export async function person(browser: Browser, s: Seeded, { userId, name, ...opening }: { userId?: string; name?: string; [field: string]: unknown } = {}) {
  const app = await browser.newContext({ baseURL: E2E.baseUrl });
  const headers: Record<string, string> = { authorization: `Bearer ${s.publishable}` };
  if (userId) headers['inlet-user-token'] = (await (await app.request.post(`/v1/projects/${s.projectId}/user-tokens`, { headers: { authorization: `Bearer ${s.secret}` }, data: { userId, ...(name ? { name } : {}) } })).json()).token as string;
  else if (name) opening.name = name;
  const send = async (path: string, data: Record<string, unknown>) => {
    const answer = await app.request.post(`${s.base}/client/${path}`, { headers, data: { messageId: randomUUID(), ...data } });
    expect(answer.status(), await answer.text()).toBe(201);
    const body = (await answer.json()) as { conversation: { id: string; number: number; state: string }; participantSecret?: string | null };
    if (body.participantSecret) headers['inlet-participant'] = body.participantSecret;
    return body.conversation;
  };
  return {
    /** Their first message, which opens a conversation. */
    open: (text: string, more: Record<string, unknown> = {}) => send('conversations', { text, ...opening, ...more }),
    say: (id: string, text: string, more: Record<string, unknown> = {}) => send(`conversations/${id}/messages`, { text, ...more }),
    image: async (buffer: Buffer, fileName = 'screenshot.png') => {
      const answer = await app.request.post(`${s.base}/client/uploads`, { headers, multipart: { file: { name: fileName, mimeType: 'image/png', buffer } } });
      expect(answer.status(), await answer.text()).toBe(201);
      const body = (await answer.json()) as { attachment: { id: string }; participantSecret: string | null };
      if (body.participantSecret) headers['inlet-participant'] = body.participantSecret;
      return body.attachment.id;
    },
    /** What they read, as their application does. */
    read: async (id: string) => (await (await app.request.get(`${s.base}/client/conversations/${id}`, { headers })).json()) as { conversation: { state: string }; entries: { kind: string; text: string; author: string | null; attachments: unknown[] }[] },
    close: () => app.close(),
  };
}

/** What an agent does with the project's secret key. */
export const asKey = (s: Seeded) => ({ headers: { authorization: `Bearer ${s.secret}` } });
