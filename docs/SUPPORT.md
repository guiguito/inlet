# Support

People write to your team from inside your application or by email, and your team answers from one inbox. This page is for
whoever puts that in an application, for whoever sets up its email, and for whoever answers for the data it holds. If you answer the people,
[Support databases](USING-INLET.md#support-databases) shows the inbox.

Beside each conversation, the inbox shows what else your Inlet knows of the person, their crashes first.

## Contents

- [What it is](#what-it-is)
- [Who is asking: the two proofs](#who-is-asking-the-two-proofs)
- [Set it up](#set-it-up)
- [Your backend: a route that gives a user token](#your-backend-a-route-that-gives-a-user-token)
- [Your application, in a browser](#your-application-in-a-browser)
- [Your application, in React Native](#your-application-in-react-native)
- [Answering by email](#answering-by-email)
- [Conversations from a form](#conversations-from-a-form)
- [What your team sees beside a conversation](#what-your-team-sees-beside-a-conversation)
- [Waiting for a crash to be fixed](#waiting-for-a-crash-to-be-fixed)
- [Reports](#reports)
- [The reply target](#the-reply-target)
- [Ratings](#ratings)
- [Webhooks](#webhooks)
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
| **Message** | What the person wrote: from the application with up to five images, or by email with files |
| **Reply** | What your team answered. It leaves ten seconds after Send, and its author can take it back until then |
| **Note** | A text for the team. The person never sees it |
| **State** | `new` and `open` wait for your team, `waiting` waits for the person, `solved` waits for nobody |
| **Number** | 1, 2, 3 in each database, to say aloud |

A message to a conversation that waited for the person, or that was solved, opens it again. When it was solved for more than 30 days, the message opens
another conversation that names the first.

It needs PostgreSQL and object storage, which Inlet has anyway, and no ClickHouse. It needs a mail provider only for [email](#answering-by-email). Inlet draws nothing in your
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

## Answering by email

Without this, people read your answers in your application alone. With it, they can write to an address such as `support@example.com`, your replies leave by email, and the answers come back to the
same conversation.

You need an [email database](EMAIL.md) in the same project, connected to Amazon SES or Resend, and access to the DNS of a domain of yours. The server needs `INLET_ENCRYPTION_KEY`
([Deployment](DEPLOYMENT.md#encryption-of-stored-credentials)). **Channels, Email** shows the steps and which are done. You can stop at any of them, and somebody else can go on.

### Set up email

1. **Make your email database send.** [Sending real mail](USING-INLET.md#sending-real-mail) has the steps: the provider, a sending domain, a sender, and the provider chosen for **Transactional**, which is what replies leave through. In the
   sandbox of Amazon SES only verified addresses receive your replies.
2. **Let a domain receive.** In the email database, **Delivery, Domains and senders, Add a receiving domain**. Take a name that has no mail yet, such as `help.example.com`: every address of it then comes to Inlet, and the mailboxes of
   `example.com` stay as they are. First have the provider take its mail, then create the MX record that the page shows. In the other order, mail that comes in between is refused.
   [Receiving domains](EMAIL.md#receiving-domains) has the details for each provider.
3. **Link the two.** In the support database, **Channels, Email**: choose the email database, the sender that people see, and the receiving domain that their answers come to. It takes an Admin of both databases.
4. **Add a support address**, such as `support@help.example.com`. A support database has 10 at most, unless the operator changed that. Tags you give it are put on each conversation that begins there.
5. **Test it**, on the page of the address. A message leaves as a reply would and comes back through your provider. It opens no conversation. An address on a receiving domain of the test connection cannot be tested: it is for tests, and receives nothing from people.
6. **Give people the address**, or forward to it the mailbox they know already.

### Forward a mailbox you have

Do this once the test has come back: what is forwarded before is lost. Your replies come from the sender you chose, and not from the mailbox that forwards.

Some mailbox providers first send a message with a link or a code to the new address. It is an automatic message, which goes to **Filtered**, except in the 24 hours after the address was made. Later, press **Set up forwarding** on
the page of the address, as an Admin: for 24 hours, automatic messages open conversations there.

**Gmail** ([its help page](https://support.google.com/mail/answer/10957), read on December 28, 2026), on a computer:

1. **Settings, See all settings, Forwarding and POP/IMAP, Add a forwarding address.** Enter the support address and confirm.
2. Gmail writes to that address. Open the conversation in the Inbox of Inlet and follow the link of the message. If the message is in Filtered, bring it back or read it there.
3. Go back to the same page of Gmail, reload it, choose **Forward a copy of incoming mail to** the support address, and **Save Changes**.

Gmail does not forward what it takes for spam. Look into its Spam folder now and then.

**Microsoft 365** ([its help page](https://learn.microsoft.com/en-us/exchange/recipients-in-exchange-online/manage-user-mailboxes/configure-email-forwarding), read on December 28, 2026), as an administrator:

1. In the Exchange admin center, **Recipients, Mailboxes**, choose the mailbox, then **Manage email forwarding**.
2. Turn on **Forward all emails sent to this mailbox**, choose **Forward to an external email address**, and enter the support address. **Deliver message to both forwarding address and mailbox** keeps a copy.
3. **Forwarding to the outside is off by default in many organisations.** Whoever writes then gets a refusal with `5.7.520`. Allow it for this mailbox alone, with an outbound spam policy whose automatic forwarding is **On**
   ([how](https://learn.microsoft.com/en-us/defender-office-365/outbound-spam-policies-external-email-forwarding)).

**Then write to your mailbox from another address of yours**, and see that a conversation opens. The test in Inlet proves the support address, and not the forwarding.

### Who receives a reply, and when

The reply box says it before you write.

| The person | Your reply |
| --- | --- |
| Wrote last by email, from an address that is proven, or has no way to read it in your application | Leaves by email ten seconds after Send |
| Uses your application, and their address is known | Shows in the application at once. It is also emailed when they have not read it after 10 minutes: **Settings, Replies** changes that, from 0 minutes to a day |
| Uses your application, and no address is known | Shows in the application alone |
| Neither uses it nor has an address | Is refused: nobody would receive it |

- **Several replies in a row** may leave as one email.
- **An address that a member gave** goes before every other of the person, a proven one too. It says nothing of who holds it until they write from it.
- **If somebody else changes who receives it** while you write, your reply is not sent. You see who receives it now, and send it again.
- **What became of it** stands under the reply, for each person it went to. When an email bounces, the conversation is open again and says so. A member can press **Send again**, also after changing the address.
- **When email cannot leave**, because of the provider or the domain, Channels says why, and Slack is told if you turned that on. What waits is tried for 24 hours.
- **An address on the suppression list** of the email database receives nothing. An Admin of that database can lift it.
- **Others can take part.** **Add somebody**, by address, ten at most. They receive the replies sent from then on, each as an email of their own, and nothing earlier. People in copy of a message receive nothing until you add them.
- **You can write first**, with **Write to somebody**, to a user ID or to an address.

### Who wrote an email

Anybody can write an email under somebody else's address. Inlet asks your mail provider whether the domain of the sender vouches for the message (DMARC, or DKIM where there is no DMARC record).

| It says | What it means |
| --- | --- |
| Nothing special, but the address and "by email" | The sender is proven, and takes part in the conversation |
| That the sender is not verified | Anybody may have written it. Honest people too send such mail, when their domain signs nothing. **Disclose nothing on its word** |
| That the sender is not part of the conversation | Somebody else answered, such as a colleague to whom it was forwarded. They receive no reply unless you add them |

Your application shows somebody only what they wrote themselves and what is proven. The rest is for your team.

**Do not take reply addresses for secrets, nor pass them on.** Each person has an address of their own to answer to, and what is sent to it is added to their conversation. Inlet takes these addresses out of what your team sees.

### Files and pictures

- A message brings 20 files at most, 25 MB in all. **Programs are left out**, and so is what a scanner finds infected, if [scanning](DEPLOYMENT.md#malware-scanning) is on. What was left out is named, with why.
- A file is offered as a download and never opened by Inlet. A PNG, JPEG or WebP is encoded again and shown.
- The message as its sender drew it opens in a closed frame: no script runs, no picture is loaded from outside until you ask, and links do not open from there.
- Your replies can hold any file but a program, 10 MB in all, when they leave by email. For somebody who can be reached in the application alone, images only.
- An Admin can download the original of a message for 30 days, unless a virus was found in it.

### Signatures and the acknowledgement

All of them are in **Settings, Replies**, and are used in emails alone.

- **Your signature** is under your own replies. A **common signature**, set by an Admin, takes the place of everybody's own.
- **The acknowledgement** is a short message that Inlet sends by itself to whoever begins a conversation by email. It is off until an Admin turns it on and writes it in the default language. It goes only to a proven sender, once a day at most for
  an address, never to an automatic message, and to 200 people an hour at most.

### When you stop

**Unlink**: no reply leaves by email any more, new messages stop arriving, and the support addresses are deleted. Conversations stay, and people who use your application go on reading your answers there. Answers to replies already sent still arrive in
their conversations, which say that nobody can answer by email. Deleting the [receiving domain](EMAIL.md#receiving-domains) ends that too. If replies still wait to leave, you are told how many, and must agree to lose them. Deleting the email database or the project
asks the same. **Stop the forwarding of your mailboxes too**: mail to an address that nobody uses is deleted unread.

## Conversations from a form

A response to a form can become a conversation, so that you can answer it.

- **By hand**: open the response, and press **Open a conversation** in its support card. It takes a Creator or an Admin of the support database.
- **By a rule**: **Channels, Forms**. Every submission of a feedback database opens a conversation, or only those that choose certain answers to a choice question. It concerns the submissions that come after the rule. An Admin of both databases makes it, and a support database has 20 at most.

The conversation holds the text and choice answers, each under its question, and copies of the images. Nothing is sent by it. A submission opens one conversation at most in each support database.

**Nothing proves who filled in a form.** The address is what they typed, and the user ID what the application said. Your reply goes to that address, so put nothing in it that only the owner of an account may know. Without an address in the form, nobody can receive
your reply: the card says so before you open the conversation.

When you delete the submission, the conversation stays. When you erase the person, both go.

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
- `analytics.screen('Checkout')` shows in the panel as `screen_viewed “Checkout”`. No other param of an event is shown: the profile it leads to has them.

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

## Reports

**Reports**, beside the inbox, shows how your team answers: the days you choose, beside the same number of days just before. Anybody who can read the database can open it. It is split by channel, tag, assignee or app version.

| Figure | What it counts |
| --- | --- |
| **Opened** | Conversations opened, on the day they were opened |
| **Solved** | Times a conversation was solved, on that day. One opened again and solved once more counts twice |
| **Reopened** | Times a solved conversation was opened again |
| **Waiting for the team now** | Those in **To answer** today, whatever days you chose, with how long the oldest has waited |
| **Time to first reply** | From the person's first message to the first reply that left, from a person, or from a key where keys may reply. The acknowledgement does not count. On the day the conversation was opened; one without a reply yet is not in it |
| **Time to solution** | From the first message to the last time it was solved, on the day of that solution |
| **Solved the problem** | The share of **Yes** among the [ratings](#ratings). Below 10 answers no share is shown |

- Times are clock time, nights and weekends included, shown as the median (half were quicker) and the 90th percentile (nine of ten were quicker). Conversations that your team opened are in neither time.
- Days are those of the reader's time zone. What happened in the last minute or so may be missing. A range is at most 366 days.
- Conversations in **Filtered** are left out, and a merged one counts once.
- Split by channel, the two groups are **By email** and **Not by email**: the application, a form, your backend or your team.
- The ten tags and the ten app versions with the most conversations are listed, each beside the days before. Where the project measures crash-free sessions in an [analytics database](USING-INLET.md) that you can read, they stand beside the app version.
- **Split by assignee** names a member only to an Admin, or to themselves. It is there to share the work, and ranks nobody.
- **The figures outlive the conversations.** When retention or an erasure deletes one, last month does not change: what stays holds times to the quarter of an hour, a channel, tags, an app version, an assignee and ratings, and nothing that names the person. They go with the database.

## The reply target

How long somebody may wait for an answer. It is off until an Admin switches it on: **Settings, General, Reply target**, **Mark conversations Late**, and 1 to 168 hours.

A conversation is **Late** when the person has waited for longer than that, it is new or open, and it is not snoozed. Nights and weekends count. It is marked in the list and in the conversation, and announced once for each wait, to [Slack](USING-INLET.md) if the database has it. When several become late together, as when you set the target while people already wait, one message gives their number.

The wait runs from the first message of the person that your team has not answered, however much they write after it. Answer it and it is no longer Late.

## Ratings

**“Did this solve your problem?”**, with Yes, No and a comment if the person wishes (at most 1,000 characters, plain text). Off until an Admin switches it on: **Settings, General, Ratings**.

1. A member, or a key, solves a conversation. A conversation that was solved by itself, after nobody answered, asks nothing.
2. The person is asked in your application, if it [shows the question](../packages/sdk/README.md#asking-whether-it-was-solved): the SDK only says that there is one. Where the reply that solved it also left by email, the question stands at its foot with a link.
3. A **No** opens the conversation again, and it waits for your team. A Yes changes nothing.
4. The answer and the comment appear in the conversation, in the exports, and in **Reports**.

- A first answer is taken for 30 days after the solution, and can be changed for seven days after the first. Each new solution asks anew. Nothing is asked in Filtered, or in the application of a person you blocked.
- **The link in an email answers for whoever has it**, such as somebody the email was forwarded to. The page shows your public name and nothing of the conversation. Opening the link records nothing, because mail scanners open links: only pressing a button does, and a program that says it is one records nothing. One link takes ten answers an hour.
- The link leads to your server's own address (`INLET_PUBLIC_URL`). If that address is private and only a [link domain](DEPLOYMENT.md#link-domains-for-email) is public, the link leads nowhere: leave ratings off.
- **Switching ratings on asks about the past 30 days too**: a person who opens your application is asked about a conversation that your team solved before, and a No opens it again. After you switch them off, an email that was waiting may still leave with the question, whose page then says that it is closed.
- The words of the page come in 18 languages, chosen from the conversation's language.

## Webhooks

A webhook tells a program of yours what happens in a support database, within seconds. A signed-in Admin creates one in **Settings, Webhooks**, and chooses its events. A secret key can list them, read what was sent, pause, test, send again and delete, but not create or change one, since a webhook would outlive the key.

**Before the first one**, whoever runs the server allows the address in `INLET_WEBHOOK_ORIGINS` and sets `INLET_ENCRYPTION_KEY` ([Deployment](DEPLOYMENT.md#outbound-webhooks)).

| Event | When |
| --- | --- |
| `conversation.opened` | A conversation begins, with the message it began with. One the team opens is told once its first reply leaves; one brought back from Filtered is told when it comes back |
| `conversation.state_changed` | It is `new`, `open`, `waiting` or `solved`, or was merged into another |
| `conversation.assigned` | Its assignee changed |
| `conversation.tagged` | Tags were added or removed. Not when a tag is deleted from the database |
| `conversation.rated` | The person answered the question |
| `message.received` | Another message came from the person |
| `reply.sent`, `reply.failed` | A reply left; an email of one could not be delivered |

`["*"]` asks for all of them. **Notes are never sent.** Nothing is sent of a conversation in Filtered, nor of an erasure. What a reply does is told when it leaves, so one you take back within ten seconds was never told. [API.md](API.md#what-each-support-event-carries) shows the data of each.

**What a webhook holds is personal data**: the text of messages and replies, and the address and the user ID of the person, each with whether it is proven. Give it only to a program you would give the inbox to.

### Checking a request

A request looks like those of email databases, with `databaseId` of this support database, and is signed the same way:

```
Inlet-Webhook-Id: whd_4jm2v8qk6rtx9wzc
Inlet-Webhook-Timestamp: 1766577600
Inlet-Webhook-Signature: v1=5d1e…
```

The body is exactly what is signed, so read it raw, before any parser. Copy the `verify` function of [Telling your own programs](EMAIL.md#telling-your-own-programs-webhooks), with the secret shown once when you created the webhook. It refuses a request signed more than five minutes from your clock, so keep it set.

- **Two secrets during a rotation.** After you rotate the secret, the old one signs too for 24 hours, so the header holds two signatures, split by a comma. The function accepts the request if either matches: change your program's secret within the day.
- **The same event can come twice.** Every attempt of a delivery has the same `Inlet-Webhook-Id`. Keep the IDs you have handled, and drop those you know. The order is not promised: use `occurredAt`.
- **Answer 2xx within 8 seconds**, and do the work afterwards. A redirect counts as a failure. A delivery is tried nine times over 24 hours. After three days of failures the webhook is disabled and the team is told in Slack; events wait for 30 days while it is paused or disabled.
- At most 10 webhooks in a database. The log of deliveries is kept for 30 days.

## Messages from elsewhere

Your backend can bring in what somebody said in a place Inlet does not know, such as a forum. This takes a secret key:

```bash
curl https://inlet.example.com/v1/support-databases/sup_…/conversations \
  -H "Authorization: Bearer isk_…" -H "Content-Type: application/json" \
  -H "Idempotency-Key: forum-post-8812" \
  -d '{ "from": "person", "text": "How do I export my data?", "email": "ada@example.com", "source": "Forum" }'
```

Your team sees which key added it. Say who the person is with an address, a user ID or both:

- **`email`** is stored as given by your backend (**vouched**), not as proven. With an address alone, your team answers by [email](#answering-by-email), once that is set up, and cannot answer before.
- **`userId`** is stored as **proven**. The conversation is then shown to that user in your application, and your team can answer there. Send one only when your own backend knows who wrote, as when they
  were signed in to your product. **Never copy it from what somebody typed**: a stranger could then write in the name of one of your users. When you are not sure, leave it out and give the address.

**Before you import old conversations, switch off "A new conversation"** under Settings, Notifications, and switch it on again afterwards. Each one you add
queues a Slack message of its own, and Inlet sends about 40 a minute for all its databases together: a thousand conversations would hold back your crash and
email alerts for 25 minutes.

The `Idempotency-Key` makes the request safe to send again. [Sending again safely](API.md#support-sending-again-safely) says how.

## What an agent may do

An agent connected over [MCP](MCP.md#customer-support-tools) works with a secret key of the project. It can read and search the inbox, read what the panel shows, from every database of the project, link crashes, set states, assign, tag, snooze,
write notes, mark spam, block people, open a conversation from a submission, test a support address, read the reports, pause, test and delete webhooks, and **propose** a reply. A member of your team reads the proposal and sends it, under their own name.

**By default it cannot write to a person.** An Admin can allow it under **Settings, Keys and agents**, and chooses the name people then see. A key may then send one reply after
each message the person wrote, and 100 an hour in all, in the application and by email. An email whose sender is not verified gives it no reply.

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
6. Check where each database sends things: the Slack webhook, and the webhooks of email and support databases. Of a Slack webhook Inlet shows only the host and the last four characters: if you are not sure that it is yours, save yours again.
   Check that key replies are as you left them.

If somebody the key had invited as an Admin removed you from the project or lowered your role, whoever runs the server can
[make you an Admin again](DEPLOYMENT.md#when-nobody-who-should-is-an-admin-any-more). Then begin again with step 1.

## The personal data it holds

Your team answers for this data, as the one who decides why it is collected. Inlet runs where you install it, and these others can hold some of it too:

- **The company that runs your agent's model.** An agent connected over MCP reads messages, names, addresses and user IDs, and what it reads goes to its model.
- **Whoever hosts your server, your database, your object storage and your backups.**
- **Your mail provider**, once email is set up. It takes every message before Inlet does, and every reply. Inlet deletes what it took from Amazon SES. Resend keeps received mail for 30 days, and gives no way to delete it sooner.
- **Slack**, if you turn it on: see below.
- **The programs of your webhooks**, which receive the texts, addresses and user IDs ([Webhooks](#webhooks)).
- **The programs you give a secret key to**, and the files you export.

Name them where you tell people what becomes of their data.

| What | Where it comes from |
| --- | --- |
| The text of messages, and images. An image is encoded again, without its metadata | The person |
| Of an email: its subject, its sender, who was in copy, its text and HTML, its files, and the original for 30 days | The person, and whoever writes to a support address |
| What became of each reply by email, and the address it went to, in the log of the email database | The mail provider |
| The answers of a submission that opened a conversation, with copies of its images | The person |
| A name and an email address | Typed by the person, written from, given by your backend, or by a member |
| The user ID, the latest ten session IDs and the installation ID | The SDK. `identity: false` stops all three; a user token still names the user |
| The platform, the operating system, the version of your application, the runtime, the language | The SDK |
| Up to 20 attributes, such as a plan | Your application |
| How far the person has read | The SDK |
| Replies, notes, proposed replies, drafts, tags, and the reason of a block | Your team and your agents |
| Whether they were helped, and their comment | The person, or whoever pressed the link of their email |

**Not stored**: the network address, the country, the page, the user agent. Behind a trusted proxy the address is counted in memory, to slow down a flood, and never written.

People also paste things you did not ask for, such as a password. An Admin can delete a conversation.

**How long.** A conversation is deleted 24 months after its last entry, with its files and the originals of its emails. An Admin sets 1 to 120 months, or no limit. One that waits for your team is never deleted by
age. One in Filtered is deleted after 30 days.

**When somebody asks for their data**: **One person…** in the export menu of the inbox, or `POST …/export/person`. Notes, conversations that only claim to be theirs, and what an address wrote in the conversations of others are listed apart, for you to decide.

**When somebody asks to be forgotten**: erase their user ID, their address or their installation ID from the
[settings of the project](USING-INLET.md#honouring-an-erasure-request). Their conversations go whole, with their files, their emails and what the email log said of them. An address that took part in the conversation of somebody else is taken out of it, with what it
wrote and what the emails of others quote of it. **Erase the address too**: a user ID or an installation ID does not reach the conversations they began by email, nor what they wrote by email in those of others. When a member had replaced their address, erase the old one as well: the conversation
is found whole by the address it has now.

**Some quotes can stay**, and the answer of the erasure lists which: one that Inlet does not recognise as a quote, one with the answer below or between its lines, a forwarded email, words that somebody else wrote too, and a line in which somebody names the person in their own words. Search the inbox
for them where it matters. The name of the person is known only from emails they sent in the last 30 days, so do not wait long.

**Words of others can be lost with a quote**, though rarely: what they wrote below or between the lines of a quote without `>` marks, as Outlook writes it, when something stands above it. An email that was
nothing but a marked quote of the person is empty afterwards, and disappears from the application of whoever sent it. One that begins with Outlook's headers, with nothing above them, is left whole: it is one of the quotes that can stay.

The preview names the conversations that stay and lose part of
what stands beside them, because it came from what you erase. It does not reach your backups, the files you exported,
what Slack received, what your webhooks already sent to your own programs, which are not told of an erasure, the copies of your mail provider, the mailboxes that mail came from or went to, or what the provider of your agent's model kept of what the agent read.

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

**By email**, no message is refused either. These go to **Filtered**: spam, as Amazon SES judges it (Resend gives no such verdict); automatic messages, such as an out-of-office answer; mail from somebody you blocked; more than 20 conversations an hour from one address; and new
conversations past 1,000 emails an hour or 1,000 MB a day in one support database. Past those last two, messages to a conversation that exists still arrive, without their files. An automatic answer to a conversation that exists is shown there and changes nothing.
The same 20 an hour hold for one address in submissions that a rule opens, and past 100 an hour in all the next ones wait in Filtered.

Your team can **block** a device, a verified user ID, an address or a domain. Whoever is blocked in the application can still read, and cannot write. What a blocked address or domain sends by email goes in Filtered, or is folded in a conversation that exists. The domain of a public
mailbox provider, such as gmail.com, is refused, since it would silence everybody there. Anybody can write under the address of another, so block an address only when its mail is proven.

## What is not there yet

**Answers to newsletters and campaigns do not open conversations.** It is specified in the [requirements](prd/customer-support.md) and comes with a later release.
