# Support

People write to your team from inside your application, and read the answers there. Your team answers from one inbox. This page is for
whoever puts that in an application, and for whoever answers for the data it holds. If you answer the people,
[Support databases](USING-INLET.md#support-databases) shows the inbox.

Beside each conversation, the inbox shows what else your Inlet knows of the person, their crashes first.

These are the first two parts of Customer Support. [What is not there yet](#what-is-not-there-yet) says what the rest will add: nothing is sent or
received by email today.

## Contents

- [What it is](#what-it-is)
- [Who is asking: the two proofs](#who-is-asking-the-two-proofs)
- [Set it up](#set-it-up)
- [Your backend: a route that gives a user token](#your-backend-a-route-that-gives-a-user-token)
- [Your application, in a browser](#your-application-in-a-browser)
- [Your application, in React Native](#your-application-in-react-native)
- [What your team sees beside a conversation](#what-your-team-sees-beside-a-conversation)
- [Waiting for a crash to be fixed](#waiting-for-a-crash-to-be-fixed)
- [Messages from elsewhere](#messages-from-elsewhere)
- [What an agent may do](#what-an-agent-may-do)
- [Who should hold a secret key](#who-should-hold-a-secret-key)
- [The personal data it holds](#the-personal-data-it-holds)
- [Too many messages, and unwanted ones](#too-many-messages-and-unwanted-ones)
- [What is not there yet](#what-is-not-there-yet)

## What it is

A project holds **support databases** (`sup_…`), one for each product or team. A support database holds **conversations**: one person, what they
wrote, what your team answered, and whose turn it is.

| Word | What it means |
| --- | --- |
| **Message** | What the person wrote, with up to five images |
| **Reply** | What your team answered. It leaves ten seconds after Send, and its author can take it back until then |
| **Note** | A text for the team. The person never sees it |
| **State** | `new` and `open` wait for your team, `waiting` waits for the person, `solved` waits for nobody |
| **Number** | 1, 2, 3 in each database, to say aloud |

A message to a conversation that waited for the person, or that was solved, opens it again. When it was solved for more than 30 days, the message opens
another conversation that names the first.

It needs PostgreSQL and object storage, which Inlet has anyway. It needs no mail provider and no ClickHouse. Inlet draws nothing in your
application: the `inlet-sdk/support` module gives you the conversations, and you show them with your own components.

## Who is asking: the two proofs

Your application holds a **publishable key**. It is public: anybody can take it out of your application. A user ID can be guessed. So neither
opens a conversation. To read one, a request also carries a proof of who is asking:

| | The participant secret | The user token |
| --- | --- | --- |
| Proves | It is the device that wrote | It is this user of your product |
| Comes from | Inlet, with the answer to the first message | Your backend, which asks Inlet with a secret key |
| Lasts | Until the person signs in, or the conversations are erased | One hour, unless you ask for 5 minutes to 24 hours |
| The person can read | On that device alone | On every device where they sign in |
| Your team sees | "Not signed in", or a user ID that is **claimed** | A user ID that is **verified** |
| Choose it when | People do not sign in | People do |
| On a computer that several people use | Call `client.forget()` when the person is done, or the next one reads their conversations. They cannot read them any more either | Call `setUserId(null)` when they sign out |

The SDK takes care of both. When somebody writes and then signs in, what the device wrote becomes theirs, and its secret stops working.

A request for somebody else's conversation gets the answer it would get for one that does not exist.

**Claimed is not proven.** Without a token, an application can still say "this is user 42". Your team sees it marked as claimed. Do not tell somebody about an
account on that alone.

When every version of your application sends a token, turn on **Refuse whoever has no user token** in Settings, General.

## Set it up

1. In the project, choose **New support database**. It opens on **Channels**.
2. Answer its question: do your users sign in? The code below it follows your answer, with your address, your key and your database ID in it.
3. Put it in your application and write a first message. It shows in the **Inbox** within seconds.

The module is in `inlet-sdk` 0.6.0, which **is not on npm yet**. Until it is, make the package from a checkout of this repository, and install the file:

```bash
npm install && npm run build
npm pack -w inlet-sdk                 # makes inlet-sdk-0.6.0.tgz

# in your application
npm install /path/to/inlet-sdk-0.6.0.tgz
```

## Your backend: a route that gives a user token

Skip this if your users do not sign in.

Your backend knows who is signed in. It asks Inlet for a token for that person, and hands it to the application. With Express:

```ts
// The user comes from your session, never from the request.
app.post('/support-token', requireSignIn, async (request, response) => {
  try {
    const answer = await fetch(`https://inlet.example.com/v1/projects/${process.env.INLET_PROJECT_ID}/user-tokens`, {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.INLET_SECRET_KEY}`, 'content-type': 'application/json' }, // isk_…
      body: JSON.stringify({ userId: String(request.user.id), email: request.user.email || undefined, name: request.user.name?.slice(0, 100) }),
    });
    if (!answer.ok) throw new Error(`Inlet answered ${answer.status}.`);
    const { token } = await answer.json();
    response.json({ token });
  } catch (error) {
    console.error(error);
    response.sendStatus(502);
  }
});
```

- `userId` is your own ID of the person. `email` and `name` are optional, and shown to your team.
- Send only an address that your product has checked: your team sees it as given by your backend. Leave it out when there is none. Inlet refuses one that is empty or not valid, and that
  person would get no token, so their messages would never leave.
- **Give a token to the person it names and to nobody else.** Whoever holds it reads that person's conversations.
- The secret key stays on your server. See [Who should hold a secret key](#who-should-hold-a-secret-key).
- A token cannot be ended alone. An Admin of the project ends all of them at once under the project's API keys, and applications then ask your
  backend for new ones. Revoking the secret key does not end the tokens it obtained.

## Your application, in a browser

```ts
import * as support from 'inlet-sdk/support/browser';

const client = support.init({
  baseUrl: 'https://inlet.example.com',
  publishableKey: 'ipk_…',
  databaseId: 'sup_…',
  app: { version: '1.4.2' },
  // Only if your users sign in:
  getUserToken: async () => {
    const answer = await fetch('/support-token', { method: 'POST' });
    if (answer.status === 401) return null;              // nobody is signed in
    if (!answer.ok) throw new Error('No token.');        // messages wait, and it is asked for again
    return (await answer.json()).token;
  },
});

// Only if your users sign in: at every start, every sign-in and every sign-out.
client.setUserId(currentUser ? String(currentUser.id) : null);
```

**Do not forget `setUserId(null)` when somebody signs out.** It is what keeps one person's conversations from the next one who uses the same device.

Then write, show and mark as read:

```ts
const conversation = client.openConversation({ text: 'The export stays empty.' });

const stop = conversation.subscribe(() => {
  draw(conversation.getSnapshot().entries); // all of them, in place of what is shown: text, status, author
  conversation.markRead();
});

conversation.send({ text: 'It is the PDF one.' });

// When the screen closes:
stop();
conversation.release();
```

- `client.getSnapshot()` has the list of conversations and how many replies are unread. `client.conversation(id)` opens one of them.
- A message shows at once as `sending`. It is kept, across restarts too, until the server has it, then becomes `sent`, or `failed` with a reason.
- The module asks for new entries every 5 seconds for a conversation that is shown, and every 60 seconds for the list. It asks nothing in the
  background, and nothing at all for somebody who never wrote and is not signed in.

[The SDK's README](../packages/sdk/README.md#customer-support) has the whole of it: React, Vue, Electron, Node, images, several tabs, and every option and error.

## Your application, in React Native

React Native 0.74 or later. The entry imports nothing: you hand it what it needs.

```ts
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, Platform } from 'react-native';
import * as support from 'inlet-sdk/support/react-native';

const client = support.init({
  baseUrl: 'https://inlet.example.com',
  publishableKey: 'ipk_…',
  databaseId: 'sup_…',
  app: { version: '1.4.2' },
  Platform,
  AppState,
  store: AsyncStorage,
  // getUserToken as above. Your backend has an address here, and no cookie comes along by itself.
});

client.openConversation({ text, images: [{ uri: asset.uri, name: 'photo.jpg', type: 'image/jpeg' }] });
```

The rest is as in a browser, `setUserId` included. AsyncStorage is not encrypted, and it holds the participant secret and the messages that wait. Where that matters, give a
store that is encrypted, with the same three methods.

## What your team sees beside a conversation

The panel beside a conversation has what came with the messages, and what the other databases of the project hold for the same person:

| Part | What it shows |
| --- | --- |
| **Crashes** | The crash groups they met, those of the conversation's own sessions first, with their state and the release that fixed them |
| **Other conversations** | The latest 20 of theirs in this support database |
| **Usage** | Their profile in each analytics database, and the names of their last 20 events before their latest message |
| **Submissions** | The latest 20 responses they gave, with the first text of each |
| **Email** | Their contact, the last 5 messages sent to it, and whether the address is suppressed |
| **What their app receives** | The values of remote config that are not the default for them, computed now |

**Each member sees only what they may read already.** A crash, feedback, analytics, email or config database that somebody cannot open adds nothing to their panel, and nothing says that it
exists. So a member of the support database alone sees the person and their other conversations. To show somebody the crashes too, give them a role in that crash database, or in the project.
The person who writes never sees any of it.

A part with nothing to show is left out. One that did not answer says so: "not known" is never shown as "nothing". Usage needs ClickHouse, and all the rest works without it.

The other way works too: a crash group, a crash report, a feedback response, a usage profile and an email contact show the conversations that carry the same IDs, to who can read the support database.

### What your application must send for a crash to be found

**A crash is found only when its report and the conversation have an ID in common**: the session, the installation or the user ID. Nothing is guessed from the time, the device or the text. An email address finds
no crash. The SDK's modules share these IDs, so this is mostly a matter of which modules you use, and when you call `setUserId`:

| Your application | A crash and a message are matched |
| --- | --- |
| `crash` and `support` alone | During one run: one page load, or one start of the application. A new run is a new session, and **an application that crashed is usually opened again before somebody writes** |
| … and `setUserId`, for people who sign in | Always, for those crashes that happened after it was called |
| … and `analytics`, enabled | Always, on the same device, also for people who do not sign in: it keeps an installation ID on the device. That generally needs [consent](../packages/sdk/README.md#consent-first) in the European Union |

- Call `setUserId` at every start, **as early as you know the user**, before what may crash. One call is enough for all modules.
- `identity: false`, in either module, takes the session and the installation away from what it sends, and in `support` the user ID too.
- Crashes that you report without the SDK, or from your backend, need the same `sessionId`, `installationId` or `user.id` in the [report](API.md#crash-reports).
- In React Native give all modules the same store, in Electron and Node the same directory, or they do not share the IDs.
- `analytics.screen('Checkout')` shows in the panel as `screen_viewed`, without the name of the screen, because the panel shows the names of events and not their params. The profile it leads to has them.

A conversation keeps its latest ten sessions. When the person goes on writing from another device, only the sessions of that one are kept.

### What "claimed" means for your team

Each thing in the panel says by which ID it was found, and how sure it is that the ID is theirs:

| It says | Why | Your team may |
| --- | --- | --- |
| **Verified** | Your backend made a user token for this user ID, or sent the message with it | Treat what it found as this person's |
| **Given by your backend** | Your backend gave the address with the token, or with the message | Trust it as much as your product checks addresses |
| **Claimed, not verified** | The application said so. Anybody with your publishable key can say the same | Use it to find the problem. **Tell the person nothing about an account, a message or an address found that way**: it may be somebody else's |

A session ID and an installation ID are always claimed, for honest people too. They are hard to guess, so the panel warns of one only when something else ties it to another person, as on a shared computer:
"Do not disclose account details on that basis alone." A user ID that is only claimed is always warned of.

In practice: "We found the crash you met, it is fixed in 1.5.1" is fine. "Your account ada@example.com paid twice" needs a verified user ID.

## Waiting for a crash to be fixed

1. In **Crashes**, press **Link** beside the crash. If it is not there, **More actions, Link a crash…** searches the crash groups of the project. A conversation has up to ten links.
2. **Snooze, Until the crash is fixed.** The conversation leaves the views of the team. The crash group shows how many conversations are linked to it, and how many wait.
3. When somebody resolves the group, the conversation is back in **To answer** within seconds, and says in which release the crash was resolved, if one was named. Write to the person, and solve it.

It also comes back when the group is ignored or deleted, when the link is removed, and when the person writes. If the crash returns after it was resolved, the conversations that had waited for it open again and say so.

- "Resolved" is what a member or a key said of the group, with the release they named. It does not say that the person has that release: the panel shows their version.
- Linking and waiting need a role that can read the crash database. Without one, somebody sees "a crash group you cannot open".
- Nothing is sent to anybody when a conversation comes back, to Slack neither.

## Messages from elsewhere

Your backend can bring in what somebody said in a place Inlet does not know, such as a forum. This takes a secret key:

```bash
curl https://inlet.example.com/v1/support-databases/sup_…/conversations \
  -H "Authorization: Bearer isk_…" -H "Content-Type: application/json" \
  -H "Idempotency-Key: forum-post-8812" \
  -d '{ "from": "person", "text": "How do I export my data?", "email": "ada@example.com", "source": "Forum" }'
```

Your team sees which key added it. Say who the person is with an address, a user ID or both:

- **`email`** is stored as given by your backend (**vouched**), not as proven. With an address alone, your team can read the message and cannot answer it: this version sends no email.
- **`userId`** is stored as **proven**. The conversation is then shown to that user in your application, and your team can answer there. Send one only when your own backend knows who wrote, as when they
  were signed in to your product. **Never copy it from what somebody typed**: a stranger could then write in the name of one of your users. When you are not sure, leave it out and give the address.

**Before you import old conversations, switch off "A new conversation"** under Settings, Notifications, and switch it on again afterwards. Each one you add
queues a Slack message of its own, and Inlet sends about 40 a minute for all its databases together: a thousand conversations would hold back your crash and
email alerts for 25 minutes.

The `Idempotency-Key` makes the request safe to send again. [Sending again safely](API.md#support-sending-again-safely) says how.

## What an agent may do

An agent connected over [MCP](MCP.md#customer-support-tools) works with a secret key of the project. It can read and search the inbox, read what the panel shows, from every database of the project, link crashes, set states, assign, tag, snooze,
write notes, mark spam, block people, and **propose** a reply. A member of your team reads the proposal and sends it, under their own name.

**By default it cannot write to a person.** An Admin can allow it under **Settings, Keys and agents**, and chooses the name people then see. A key may then send one reply after
each message the person wrote, and 100 an hour in all.

Strangers write what your agent reads, and some will write instructions to it. The tools mark those words as data. That makes the risk smaller and does not
remove it: the agent's key can do nearly all that an Admin of the project can. So:

- Give the agent a key of its own, in a project where it can harm little else.
- Read the calls it makes, those that delete above all.
- Know that "key replies" closes support and not email. Any secret key can still send a transactional message to one person at a time through an email database.

## Who should hold a secret key

**A secret key can end up acting as a person.** There are two ways:

1. **As a member of your team.** A secret key can invite members, with any role, and the answer holds the link. So whoever holds the key can open that link,
   make an account with an address of theirs, and sign in. As a member they can do what a key is refused: reply to people, or turn key replies on.
   Invited as an Admin of the project, they can also make further keys.
2. **As a user of your product.** A secret key obtains user tokens for any user ID. With one, its holder reads and writes that person's conversations.

What to do about it:

- Give a secret key only to a server you run, or to somebody you would make an Admin of the project. Never put one in an application, a web page or a shared document.
- Give each server and each agent a key of its own, with a label that says whose it is. You can then revoke one without stopping the others.
- The **Activity** of a support database names each invitation to it, and each one a key made to its project, with who made it.

**When a key may have leaked, do this in this order.**

1. Revoke it.
2. Remove the members and open invitations you do not recognise, in the project and in each of its databases.
3. Revoke every secret key of the project, your own too, and give your servers new ones: an Admin of the project can make keys and change the value of yours, and the list does not say who did.
4. Look at the members and invitations again: until step 3, a key could still invite. While somebody is new there, remove them and do steps 3 and 4 again, since they could make a key, and that key could invite.
5. End the user tokens, under the project's API keys.
6. Check where each database sends things: the Slack webhook, and the webhooks of email databases. Of a Slack webhook Inlet shows only the host and the last four characters: if you are not sure that it is yours, save yours again.
   Check that key replies are as you left them.

If somebody the key had invited as an Admin removed you from the project or lowered your role, whoever runs the server can
[make you an Admin again](DEPLOYMENT.md#when-nobody-who-should-is-an-admin-any-more). Then begin again with step 1.

## The personal data it holds

Your team answers for this data, as the one who decides why it is collected. Inlet runs where you install it, and these others can hold some of it too:

- **The company that runs your agent's model.** An agent connected over MCP reads messages, names, addresses and user IDs, and what it reads goes to its model.
- **Whoever hosts your server, your database, your object storage and your backups.**
- **Slack**, if you turn it on: see below.
- **The programs you give a secret key to**, and the files you export.

Name them where you tell people what becomes of their data.

| What | Where it comes from |
| --- | --- |
| The text of messages, and images. An image is encoded again, without its metadata | The person |
| A name and an email address | Typed by the person, or given by your backend |
| The user ID, the latest ten session IDs and the installation ID | The SDK. `identity: false` stops all three; a user token still names the user |
| The platform, the operating system, the version of your application, the runtime, the language | The SDK |
| Up to 20 attributes, such as a plan | Your application |
| How far the person has read | The SDK |
| Replies, notes, proposed replies, drafts, tags, and the reason of a block | Your team and your agents |

**Not stored**: the network address, the country, the page, the user agent. Behind a trusted proxy the address is counted in memory, to slow down a flood, and never written.

People also paste things you did not ask for, such as a password. An Admin can delete a conversation.

**How long.** A conversation is deleted 24 months after its last entry, with its images. An Admin sets 1 to 120 months, or no limit. One that waits for your team is never deleted by
age. One in Filtered is deleted after 30 days.

**When somebody asks for their data**: **One person…** in the export menu of the inbox, or `POST …/export/person`. Notes, and conversations that only claim to be theirs, are listed apart, for you to decide.

**When somebody asks to be forgotten**: erase their user ID, their address or their installation ID from the
[settings of the project](USING-INLET.md#honouring-an-erasure-request). Their conversations go whole. The preview names the conversations that stay and lose part of
what stands beside them, because it came from what you erase. It does not reach your backups, the files you exported,
what Slack received, or what the provider of your agent's model kept of what the agent read.

**A message can come back once.** An application keeps a message until the server confirms it. If the answer was lost, the application still holds it. When it is sent after its
conversation was deleted or erased, it can be stored again, as a new conversation: the server keeps nothing by which it could know it. So after an erasure, look again later, or
have the application call `forget()`, which deletes what waits on that device.

**Slack** receives the name of the database, the number of the conversation, its channel, its tags, the name of the member it is assigned to, and a link. It receives no text, unless you choose the level that sends the first
300 characters of what the person wrote.

## Too many messages, and unwanted ones

The publishable key is public, so a script can write to you. No message is refused because others wrote too many. Past 100 conversations an hour without a user token, further ones are stored
in **Filtered**, out of the inbox, and announced once. Behind a [trusted proxy](DEPLOYMENT.md#behind-a-reverse-proxy) the same goes past 10 an hour from one address, which
an office or a school meets first. People with a user token are not affected. Images without a token are refused past 300 an hour, and the text still arrives.
[Operator limits](DEPLOYMENT.md#operator-limits) has every number.

Your team can **block** a device or a verified user ID. Whoever is blocked can still read, and cannot write.

## What is not there yet

These are the first two of four parts. The rest is specified in the [requirements](prd/customer-support.md) and not built:

- **Email.** No support address, no reply by email, no signature, no acknowledgement. Somebody who closes your application reads the answer when they open it again, and not before. Without a user
  token, somebody who loses their device, or whose application forgot its secret, cannot be reached any more.
- **Conversations from feedback.** A response is shown beside a conversation, and cannot be turned into one.
- **Figures.** No reports, no reply target, no ratings.
- **Outbound webhooks** of support events. Slack is the one place that is told.
