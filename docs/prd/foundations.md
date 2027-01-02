# Inlet — Foundations PRD

## Document Status
**Status:** Shipped: the platform every capability builds on, with Feedback Collection, Crash Reports, UX Analytics and Remote Config. The first release of Email is shipped, with the changes it needed here, FD-034, FD-035 and the amendments that name it; its second, newsletters and campaigns, is built and not released yet. The first two stages of Customer Support are built, with user tokens, FD-036, and are not released yet. Experiments is built, not released yet; In-App Messages, the Godot SDK and the Flutter SDK are specified, not released, with the amendments that name them (section 28).
**Product:** Inlet, the self-hosted place your applications report to
**Language:** English
**Notion page:** https://app.notion.com/p/3ddd33dfffca813c87daf018eec9aeb4
**Last revised:** December 29, 2026
**Capability PRDs:** Feedback Collection · Crash Reports · UX Analytics · Remote Config · Email · Customer Support · In-App Messages · Experiments · Godot SDK · Flutter SDK — subpages of this page
**Repository mirror:** `docs/prd/foundations.md`

> Section numbers are shared with the Feedback Collection PRD, so that cross-references in the text, in `docs/DECISIONS.md`, and in the code (`FR-xxx`) stay valid. A gap in the numbering means that section lives on the Feedback Collection page; sections 25 to 28 are the platform's own.

## 1. Executive Summary
Inlet is a self-hosted platform that gives a product team one place their applications report to. It began with feedback: forms designed once, collected from any client or from a shared link, read in one interface, exported as data, and operated by an AI agent through MCP. It now also collects crash reports and, from Release 8, product usage events, so that what users say, what breaks and what users do can be read side by side. From Release 9, which ships before Release 8, it also sends something back: a remote configuration that changes what a shipped application does, for everyone or for the users a team chooses, without a release. From Release 10 it also lets the team answer: Email writes to the people those signals are about, through the mail provider the team chooses. From Release 13 Customer Support holds the conversations people begin, from inside the applications or by email, until each is answered. From Release 14 In-App Messages speaks to people inside the application, whether or not they gave an address. From Release 15 Experiments, a part of UX Analytics rather than a type of its own, says whether a variant of Remote Config did better. Every capability shares the same foundations described on this page: projects, typed databases, project-owned API keys, three roles at two scopes, invitation-only accounts, notifications, export, deletion with asynchronous purge, rate limits that platform users cannot configure, one Docker deployment with optional services behind compose profiles, one brand, and one SDK.

A capability is a **database type**. A project holds feedback, crash, analytics, config, email, support and in-app databases side by side. They share identity, access, credentials, notifications, export, deletion and MCP conventions, and differ only in what they collect or deliver, how it is stored, how it is read, and how long it is kept. This page defines the shared part once. Each capability PRD defines its own part and nothing else.

## 2. Problem Statement
Product teams need several kinds of signal from their applications, and each kind usually arrives with its own vendor, its own SDK, its own permission model and its own bill. Feedback tools, crash trackers and analytics suites each hold a slice of the same users' experience, none of them self-hosted in a footprint a small team can run, and each one puts a third party between the team and its users' words.

Inlet separates the plumbing from the payload. Plumbing is written once and shared: accounts, projects, keys, roles, notifications, export, deletion, deployment. Each payload type is a thin capability on top. A team that adopts Inlet for feedback gets crash reporting by creating a second database in the same project with the same key.

## 3. Platform Goals
- Allow an authenticated user to create and manage multiple projects.
- Allow each project to contain one or more feedback databases.
- Support collaboration with Admin, Creator, and Viewer roles.
- Support multiple project-owned API keys and a stable identifier for each feedback database.
- Provide read-write MCP access for project administrators.
- Let one project hold databases of different types, and let every type reuse the same accounts, keys, roles, notifications, export, deletion and MCP conventions.
- Ship one TypeScript SDK, `inlet-sdk`, one for games, `inlet-godot`, and one for Flutter, `inlet_flutter`, each with one module per capability that has something to do in a client (FD-010).
- Stay one container beside PostgreSQL and S3-compatible storage, whatever the number of capabilities, with optional services — ClamAV for malware scanning, ClickHouse for analytics and the event history of Email — shipped in the same compose file behind profiles and off until enabled (FD-009).

## 4. Platform Non-Goals
The following are outside scope for the platform as a whole. Capability PRDs list their own.
- Payments, subscriptions, or usage-based billing.
- Localization of forms and the management interface. The public pages and messages of Email and of Customer Support, which people outside the team see, are localized (Email EM-450).
- Open self-service registration, email verification, and password reset. Inlet sends no account mail, invitations included, even where an email database is connected to a provider: that capability writes to the team's users, not to Inlet's.
- Multi-tenancy across organisations: one deployment serves one team.
- Per-user MCP access: MCP acts with a secret server key and project Admin authority.
- Horizontal scaling: one API instance, and one ClickHouse node for analytics, is the supported topology; the upgrade path is documented, not built.

## 5. Users and Roles
### 5.1 Platform User
A registered user who signs in to the hosted platform, creates or accesses projects, and receives permissions through a project or feedback database. Accounts are created only by redeeming an invitation link or by the deployment bootstrap.
### 5.2 Admin
An Admin can, within the scope they administer:
- Invite users by generating invitation links.
- Assign or change access levels.
- Remove users.
- Delete resources.
- Create, edit, and view feedback databases and forms.
- Permanently delete individual submissions.
A **project Admin** additionally manages project credentials, project settings, and project deletion, and holds full authority over every feedback database in the project. A **feedback-database Admin** holds Admin authority only within that feedback database.
### 5.3 Creator
A Creator can:
- Create and edit feedback databases within the granted scope.
- Build and update feedback form templates.
- View collected responses.
### 5.4 Viewer
A Viewer can:
- View feedback databases and collected responses.
- Not create, edit, share, or delete forms and resources.
> The permission matrix above and the resource/action/credential matrix in section 9.6 are the approved MVP baseline.

## 6. Core Platform Concepts
- **User:** An authenticated platform account.
- **Invitation:** A single-use, expiring link generated by an Admin that grants a specific role at a specific scope to whoever redeems it. Redeeming an invitation creates the account when the redeemer has none.
- **Project:** A top-level organizational container owned or shared by users.
- **Publishable Client Key:** A project-owned credential safe to embed in browser or mobile clients and restricted to the client flows of each database type: the client feedback flow, crash ingest, analytics ingest, the config fetch, the fetch and the report of in-app messages and, with a proof of who is asking, a person's own support conversations.
- **Secret Server Key:** A project-owned secret credential that carries project Admin authority over the API and MCP.
- **Database:** A typed collection inside a project. The type is `feedback`, `crash`, `analytics`, `config`, `email`, `support` or `inapp`. Every database has a stable public ID, a name, database-level memberships, notification settings, an export, a retention rule and a deletion path. The type decides the collection or delivery endpoint, the stored record and where it is stored, the reading interface and the retention default. Analytics events and the records derived from them live in the ClickHouse event store, as does the copy of email events a deployment that runs it keeps; files live in object storage; everything else lives in PostgreSQL.
- **Optional Service:** A service the bundled Docker configuration ships behind a compose profile, off until the operator enables it and replaceable by an external one through configuration only, on which one capability may depend and without which every other one works (FD-009).
- **Database ID:** The stable public identifier a client combines with a project credential to target one database. Prefixed by type (`fdb_`, `cdb_`, `adb_`, `cfg_`, `eml_`, `sup_`, `iam_`).
- **Notification Settings:** Per-database configuration that decides whether, where and how an event in that database is announced to the team. Slack incoming webhooks are the only destination today. Outbound webhooks, which hand events to the team's programs, are apart (FD-034).
- **MCP Server:** `inlet-mcp`, a stdio server that authenticates with a secret server key and exposes one tool per permitted HTTP operation. The platform serves the same tools over Streamable HTTP at `/v1/mcp`, for clients that connect to a URL rather than spawn a process.
- **SDK:** `inlet-sdk`, the TypeScript client that integrators embed, and its counterparts, `inlet-godot` for Godot and `inlet_flutter` for Flutter. Each is one package, with one transport and one module per capability a client takes part in.
- **SDK Identity:** The session ID, user ID and installation ID that an SDK shares between its modules (FD-016). An application claims it; it proves nothing about who the person is.
- **User Token:** A short-lived proof that the person using an application is a given user ID, which the integrator's backend obtains from Inlet (FD-036).

## 7. Platform User Journeys
Journeys 7.1 to 7.3 are on the Feedback Collection page.
### 7.4 Share Access
1. An Admin opens project or feedback database access settings.
2. The Admin generates an invitation link for a chosen role and scope.
3. The Admin sends the link to the invitee through their own channel.
4. The invitee opens the link. If they have no account, they set a password and the account is created. If they are signed in, the invitation is attached to that account.
5. The invitee receives the role at the selected scope and the invitation is consumed.
### 7.5 Add a Second Capability to a Project
1. A Creator or Admin opens a project that already holds a feedback database.
2. They create a database of another type, for example a crash database.
3. The project's existing publishable and secret keys work for it immediately; no new credential is needed.
4. They install the matching `inlet-sdk` module in their application, or enable the module of `inlet-godot` in their game or of `inlet_flutter` in their Flutter application, with the same base URL and publishable key.
5. The new database appears in the project page and the database switcher beside the feedback databases, with the same access, notification and deletion settings.

## 8. Functional Requirements
### 8.1 Authentication and Account Management
- **FR-001:** The platform shall support sign-in with email and password.
- **FR-001A:** Accounts shall be created only by redeeming an invitation link or by the deployment bootstrap. There is no open registration page.
- **FR-001B:** The deployment shall provision the first project-independent Admin account from configuration at first start.
- **FR-002:** OAuth, social login, and passwordless authentication are outside the MVP.
- **FR-003:** The platform shall associate projects, memberships, invitations, and audit-relevant actions with authenticated users.
- **FR-004:** The platform shall prevent unauthenticated access to the management interface.
- **FR-005:** Email verification and password-reset flows are outside the MVP. Possession of a valid invitation link is the only proof of identity required to receive invited access.
- **FR-006:** An invitation shall be single-use, shall expire after a platform-defined period, and shall be revocable by an Admin of its scope before redemption.
- **FR-007:** Redeeming an invitation shall grant exactly the role and scope recorded on the invitation, regardless of the email address of the redeeming account.
### 8.2 Project Management
- **FR-010:** A user shall be able to create multiple projects. The creating user becomes a project Admin.
- **FR-011:** Authorized users shall be able to view projects available to them.
- **FR-012:** A project Admin shall be able to rename and delete a project.
- **FR-013:** A project shall contain zero or more feedback databases.
- **FR-014:** A project shall always have at least one Admin. Removing or downgrading the last project Admin shall be rejected.
### 8.3 Database Management
> Written for feedback databases in the unified PRD. FD-001 to FD-009 in section 25 extend every requirement below to every database type; the cascade list specific to feedback is on the Feedback Collection page.
- **FR-020:** An authorized user shall be able to create multiple feedback databases inside a project.
- **FR-021:** Each feedback database shall have a unique, stable identifier.
- **FR-022:** Each feedback database shall correspond to exactly one logical form, with at most one active published version and zero or more submissions.
- **FR-023:** Authorized users shall be able to rename and delete a feedback database.
- **FR-024:** Deleting a feedback database shall permanently delete its form versions, submissions, answers, attachments, pending uploads, and feedback-database memberships.
- **FR-025:** Before destructive deletion, the platform shall clearly warn the user, offer CSV or JSON export, and state that the export contains data only and that screenshots must be downloaded separately before deletion.
- **FR-026:** Deleting a project shall permanently delete its feedback databases, forms, submissions, attachments, memberships, invitations, and project-owned API keys. Feedback-database role overrides do not prevent a project Admin from deleting the project.
- **FR-027:** Deletion shall be reported as complete once the database records are removed from PostgreSQL. Object-storage purge, the removal of an analytics database's events from its event store, and that of an email database's messages and their events may complete asynchronously with retries; deleted assets and events shall not be retrievable in the meantime because their authorizing records no longer exist.
### 8.7 Collaboration and Access Control
- **FR-070:** Access may be granted at project level or feedback-database level.
- **FR-071:** For users whose project role is Creator or Viewer, or who have no project role, a feedback-database assignment overrides the project role for that feedback database; otherwise the project role is inherited.
- **FR-071A:** Project Admins hold full authority over every feedback database in the project. Feedback-database assignments cannot reduce a project Admin's access, and the UI shall not offer such an assignment.
- **FR-072:** The platform shall support Admin, Creator, and Viewer roles.
- **FR-073:** Only an Admin within the effective scope shall be able to invite users, change roles, remove access, or delete resources. Only a project Admin may manage project credentials, project settings, and project deletion.
- **FR-074:** The API, MCP interface, and management UI shall enforce the same effective-role calculation.
### 8.8 API Key Management
- **FR-080:** A project Admin shall be able to generate multiple publishable client keys and secret server keys for a project.
- **FR-081:** Both credential types shall be owned by a project rather than by an individual user.
- **FR-082:** Publishable client keys may be embedded in public browser or mobile applications. They shall authorize only retrieval of the project's published forms, creation of submission intents, screenshot uploads for those intents, and final submission; the ingest routes of crash and analytics databases (Crash Reports CR-010, UX Analytics AN-010); and the fetch route of config databases, which returns the values a published config resolves to for the context the caller sends, and nothing else (Remote Config RC-040). In a support database, they shall open a conversation, and read and write a conversation only with the participant secret or the user token that proves it is the caller's (Customer Support SU-030). In an in-app database, they shall fetch the messages meant for the context the caller sends, live or about to start, and a draft sent to a test device it names, and report without identity the moments of a message, and nothing else (In-App Messages IM-058, IM-075, IM-079).
- **FR-083:** Secret server keys shall carry project Admin authority: they authorize every operation in the section 9.6 matrix marked for server keys, within their project only. Because a server key is equivalent to a project Admin, it is not subject to feedback-database role overrides. The matrix of a capability may withhold an operation from a server key where a mistake cannot be taken back or would outlive the key: installing an outbound destination or a stored credential, causing mail to many people, by whatever route, unless an Admin allows it (Email EM-150), answering a person in a support conversation, unless an Admin allows it (Customer Support SU-151), and publishing a message inside applications, unless an Admin allows it (In-App Messages IM-082).
- **FR-084:** The platform shall display a full secret server key only at creation time and store it using a non-recoverable hash or equivalent protection.
- **FR-085:** A project Admin shall be able to list, label, rotate, and revoke both credential types.
- **FR-086:** Requests shall combine a project credential with a feedback database ID belonging to that project.
- **FR-087:** The MVP shall not provide user-configurable scopes, expiration dates, origin restrictions, or usage quotas. A bound a capability sets on what it stores, such as the number of distinct event names an analytics database accepts, is a data bound, not a usage quota. A switch on a database that decides what any key may do there, such as Email's key sending, is a setting of the database, not a scope of a key.
- **FR-088:** Platform security rate limits shall apply to both credential types, invitation redemption, and public submission-intent creation. Platform users cannot configure them; the deployment operator may override the limits of collection routes, of the config fetch, of Email and of the client routes of Customer Support and In-App Messages within the bounds of FD-032. The one-click unsubscribe, the tracked links and images, the media files of messages, and the events a mail provider sends are exempt from the ceiling per address, because they come for many people from a few addresses (Email PRD section 7.1). The ceiling counts a key, a signed-in session, or an address. The limits of signing in, of invitations and of hosted forms count the address alone, whatever the request says of itself. Wherever an address is counted, an IPv6 one counts by its /64, and an IPv4 one whole, also when written as IPv6.
### 8.11 MCP Access
- **FR-120:** MCP shall authenticate with a secret server key and therefore acts with project Admin authority within one project, whether it is reached over stdio or over the platform's HTTP endpoint. Per-user MCP access is outside the MVP.
- **FR-121:** MCP shall expose the operations marked for MCP in the section 9.6 matrix and no others.
- **FR-122:** MCP responses shall expose raw permitted data, including collected email addresses, client context, and stable authenticated screenshot URLs.
- **FR-123:** MCP access shall enforce platform permissions and must not bypass project scope.
- **FR-124:** MCP shall not modify finalized submissions or their answers. Submissions are immutable; the only write against a submission is deletion.
- **FR-125:** The exact tool names and schemas are defined in the technical specification.
- **FR-126:** The platform shall serve the MCP tools over MCP Streamable HTTP at `/v1/mcp`, authenticated by a secret server key presented as a bearer token, with exactly the authority FR-120 to FR-125 describe. An agent that can only reach a URL shall therefore be able to operate a project without running a local process.
- **FR-127:** The MCP endpoint shall refuse a publishable client key and a session cookie, and shall not answer cross-origin requests. It is a server-to-server surface.

## 9. API Contract Direction
Endpoint paths and payload names are finalized during technical design, but the authentication and request flows below are MVP requirements.
- Publishable client keys authorize only the client flows of each database type: collection, the delivery of a published config and of live in-app messages, and a person's own support conversations.
- Secret server keys carry project Admin authority within their project.
- Signed-in platform users are authorized by their effective project or feedback-database role.
### 9.5 Error Model
Errors should include:
- A stable machine-readable code.
- A human-readable message.
- Field- or question-level details when relevant.
- An appropriate HTTP status.
Minimum cases include invalid credentials, inaccessible feedback database, unpublished or unknown form version, form version mismatch with intent, invalid or expired submission intent, finalized intent used with a different payload, submission deleted, invalid question ID, missing required answer, invalid option, oversized `clientContext`, unsupported or animated image, image exceeding pixel limit, oversized file, too many uploads or screenshots, expired or unauthorized attachment reference, failed upload, invalid or expired invitation, last Admin removal, stale draft revision, malformed JSON, and rate-limit exceeded.
### 9.6 Resource, Action, and Credential Matrix — Platform Rows
This matrix defines the shared operation surface. "User" means a signed-in user with the stated effective role. MCP exposes exactly the rows marked for server keys. Each capability PRD adds its own rows in the same shape. "Database" means a database of any type.

| Resource | Action | Publishable key | Secret server key / MCP | User role required |
| --- | --- | --- | --- | --- |
| Project | Create | No | No | Any signed-in user |
| Project | Rename, delete | No | Yes | Project Admin |
| Project membership | Invite, change role, remove | No | Yes | Project Admin |
| Project credential | Create, list, rotate, revoke | No | No | Project Admin |
| Database (any type) | Create, rename | No | Yes | Project Creator or Admin |
| Database (any type) | Delete, read deletion impact | No | Yes | Database or project Admin |
| Database membership | Invite, change role, remove | No | Yes | Database or project Admin |
| Database retention setting | Read, change | No | Yes | Database or project Admin |
| Notification settings | Read, change message | No | Yes | Creator or Admin |
| Notification settings | Set the webhook URL | No | No | Creator or Admin |
| Notification | Send a test message | No | Yes | Creator or Admin |
| Outbound webhook (FD-034) | Create, change the address, the events or the filters, rotate the secret, resume | No | No | Database or project Admin |
| Outbound webhook (FD-034) | Read, pause, test, delete, redeliver | No | Yes | Database or project Admin |
| Stored credential (FD-035) | Set, replace, remove | No | No | Database or project Admin |
| User token (FD-036) | Create | No | Yes, over the API; not offered over MCP | Not supported |
| User token (FD-036) | End all of a project's | No | No | Project Admin |
| Export | Any format the type defines | No | Yes | Viewer or above |
| Installation ID, user ID or email address | Preview and erase across the project (FD-033) | No | Yes | Project Admin, or the Admin of each database included |
| Invitation | Read by token, redeem | No | No | Unauthenticated, rate limited |

## 10. Data Model
### 10.1 User
- ID
- Authentication identity
- Display name
- Created and updated timestamps
### 10.2 Invitation
- ID
- Single-use token hash
- Scope: project ID or feedback database ID
- Role: Admin, Creator, or Viewer
- Created-by user ID, or the credential that created it
- Expiry timestamp
- Redeemed-by user ID and redemption timestamp, when redeemed
- Revoked timestamp, when revoked
### 10.3 Project
- ID
- Name
- Created-by user ID
- User-token secret, never returned (FD-036)
- Created and updated timestamps
### 10.4 Project Membership
- Project ID
- User ID
- Role: Admin, Creator, or Viewer
### 10.6 Database Membership
- Database ID, of any type (exactly one of feedback database ID, crash database ID, analytics database ID, config database ID, email database ID, support database ID, in-app database ID)
- User ID
- Role: Admin, Creator, or Viewer
- Not applicable to project Admins
### 10.12 Project Credential
- ID
- Owner project ID
- Type: publishable client key or secret server key
- Label
- Public key value or secret hash, as appropriate
- Prefix or fingerprint
- Created, last-used, rotated, and revoked timestamps
### 10.15 Notification Settings and 10.16 Notification Delivery
Defined in section 23. Deliveries carry a `kind` (FD-006) so one queue serves every database type.

## 11. Key Business Rules
- Project Admins have full authority over their project; feedback-database roles refine access only for Creators, Viewers, and users without a project role.
- A project always has at least one Admin.
- Accounts exist only through invitation redemption or deployment bootstrap.
- A Viewer cannot mutate forms, access settings, API keys, or resources.
- Publishable client keys may be embedded in browser or mobile clients but authorize only the client flows: collection, the delivery of a published config and of live in-app messages, and a person's own support conversations.
- Secret server keys carry project Admin authority within their project.
- Revoking either credential type prevents subsequent requests authenticated with it.
- Deleting a feedback database or project cascades to all contained response data after a warning and export opportunity.
- Authorization is evaluated against both user identity and requested resource scope.
- A database belongs to exactly one project and has exactly one type, fixed at creation.
- Every database type is reachable with the same project credentials; a capability never introduces a credential of its own. A participant secret and a user token are not credentials of the project: they add to a key the proof of who is asking, and give no authority a key lacks but over that person's own records.
- What a client says about who a person is gives access to no record of theirs. Only a user token, or a secret the server gave that device, does. It selects what a config or an in-app database delivers, which is public to anyone who holds the key.
- A capability may add resources under its database, never beside the project.
- A capability that needs an optional service is off until the operator enables it, and every other capability works without that service (FD-009).

## 12. Non-Functional Requirements
### 12.1 Security
- All traffic shall use HTTPS.
- Secrets, invitation tokens, and intent tokens shall not be logged or stored in plaintext.
- Management actions and data access shall be authorized server-side.
- Input shall be validated and safely rendered to prevent injection attacks.
- Credentials of outside services that Inlet must present again are stored as FD-035 says. Requests to outside services go only to origins the platform or the operator lists, never follow a redirect, and never run on the path of a public request.
- Uploaded files shall be validated by content rather than filename alone, checked for malicious content, bounded in decoded size, stored outside publicly executable paths, and served only after authorization, except what a team publishes on purpose: the logo of a hosted form, the media of its emails and the images of its in-app messages, which readers must see without an account.
- Security rate limits, which platform users cannot configure (FD-032), and abuse protection shall apply to public API operations, especially submission-intent creation, uploads, sign-in, invitation redemption, collection routes, the config fetch, the client routes of Customer Support and of In-App Messages, and the public pages of Email and of Customer Support.
- The deployment shall define which reverse proxies are trusted when resolving the request IP.
### 12.2 Privacy Baseline
Capability PRDs add their own privacy rules on top of these.
- The platform shall not derive geographic location from IP addresses, with one exception: an analytics database may derive the country, and nothing finer, of an ingest request, and a config or an in-app database of a fetch, holding the address in memory for that lookup only (UX Analytics AN-033, Remote Config RC-045, In-App Messages IM-003). No capability stores or logs the address of a crash or analytics ingest request, of a config fetch, of a fetch or a report of in-app messages, of a client request to a support database, or of a visit to a public page, tracked link or tracked image of Email or Customer Support, nor the context a config fetch or an in-app fetch carries, and the API logs every route by its route pattern, so that no identifier in a path or a query string reaches the log (UX Analytics AN-019).
- Client applications may supply arbitrary client context; the integrating platform user is responsible for the content, disclosure, legal basis, use, and retention of that data.
- The platform user is responsible for deciding retention, responding to respondent requests, and using collected contact details lawfully; Feedback Collector shall still provide the promised access controls, export, and destructive deletion behavior.
- A person is tracked individually in Email only after they agreed, and that choice is recorded with its proof (Email EM-251).
- No capability derives identity from network metadata or device characteristics. Identity, where a capability accepts it at all, is either supplied explicitly by the integrator and stored as an opaque string, or is a random installation or session identifier that `inlet-sdk` generates under FD-016.
- Every capability names the fields it stores and refuses the rest. "Content-free" is enforced by validation, not promised in copy.
### 12.3 Reliability Baseline
- Database deletion, object purge and the removal of analytics events from the event store are not one transaction. Records are deleted first; purge and removal run asynchronously with retries and are not user-visible.
- Background work runs in the API process without a queue service: a purge worker, a notification worker, the message and flow workers of Email and each capability's retention worker claim their work with row locks, so a second instance would not duplicate work.
- Anything a client may retry is idempotent, by intent, by event ID or by unique constraint; the capability PRD names which.
### 12.5 Accessibility
The hosted management interface and any reference form renderer should support keyboard navigation, readable validation errors, semantic labels, sufficient contrast, and assistive technologies.
### 12.6 Deployment
- The bundled Docker configuration shall persist PostgreSQL and object-storage data, and ClickHouse data when the `analytics` profile runs, across container restarts and upgrades.
- Switching to an external PostgreSQL, S3-compatible provider or ClickHouse shall require configuration changes only, with no code changes.
- An optional service (FD-009) shall start only under its compose profile. Without it the deployment starts and runs every other feature, and `/v1/health` omits the capability it serves.
- The first Admin account and trusted-proxy settings shall be supplied through configuration.

## 13. Platform Scope
What every capability inherits, shipped in Releases 1–4:
- Email-and-password sign-in with invitation-only account creation and a bootstrapped first Admin.
- Projects, project-owned publishable and secret keys with rotation and revocation, and typed databases.
- Admin, Creator and Viewer roles at project and database scope, with the project Admin holding full authority.
- Slack notifications per database: write-only webhook, queued delivery with retries, test message, visible outcome.
- Export in the formats each type defines, deletion with a warning and an export offer, asynchronous object purge.
- Security rate limits that platform users cannot configure.
- An MCP server authenticated by secret server key with one tool per permitted operation, reachable over stdio and at `/v1/mcp`.
- One Docker deployment beside PostgreSQL and S3-compatible storage, with external providers by configuration only, and optional services behind compose profiles: malware scanning since Release 2 and the analytics event store since Release 8 (FD-009).
- One brand and one voice.

## 14. Acceptance Criteria
- The deployment starts with one configured Admin account; no public registration page exists.
- An Admin can generate an invitation link for a role and scope; opening it creates an account when needed and grants exactly that role. Using the link a second time, or after expiry or revocation, fails.
- A user who creates a project becomes its Admin. Removing or downgrading the last project Admin is rejected.
- A publishable client key cannot list responses, export data, mutate forms or projects, or access MCP.
- A secret server key can perform matrix operations only within its project.
- A client cannot retrieve the form with a revoked or invalid project credential.
- An Admin can assign Admin, Creator, or Viewer access at project or feedback-database scope; a feedback-database assignment overrides the project assignment for Creators and Viewers and cannot be applied to a project Admin.
- A project Admin who holds no feedback-database assignment can still read, export, and delete every feedback database in the project.
- A Viewer can inspect responses but cannot change forms or access controls.
- Deleting a feedback database removes its records immediately and its assets become unretrievable; the UI reports completion without waiting for object purge.
- An MCP client authenticated with a secret server key can perform the matrix operations within that project and cannot edit finalized submissions.
- MCP access does not expose or mutate resources outside the key's project.
- A client that connects to `/v1/mcp` with a secret server key lists and calls the same tools the stdio server exposes. The same endpoint refuses a publishable key, a session cookie and a request carrying no credential.
- Restarting the bundled Docker deployment preserves all data, ClickHouse's included when the `analytics` profile runs. Pointing the deployment at external PostgreSQL, S3 and ClickHouse requires only configuration changes.
- Started without the `analytics` profile or a ClickHouse address, the deployment serves feedback and crash databases, `/v1/health` does not list `analytics`, and creating an analytics database is refused with `analytics_not_enabled`, naming the step that enables it (UX Analytics AN-005), and the project's erasure still deletes crash reports and submissions by installation or user ID (FD-033); with ClickHouse stopped, feedback and crash collection are unaffected.
- A project holding a feedback database and a crash database shows both on the project page and in the database switcher, and the same publishable key collects into both.
- A database-level invitation for a crash database grants exactly that role on that database and nothing on the project's feedback databases.
- Deleting a project deletes its databases of every type, their notification settings and queued deliveries, and enqueues every stored object for purge.
- A notification delivery of any kind that fails permanently is reported once and never retried; a transient failure is retried with backoff.

## 15. Success Criteria
Inlet is successful as a platform when a second capability ships without a new credential type, a new role, a new notification pipeline, a new required deployment service or a new SDK package. The measure is the diff: a capability adds tables, routes, tools and a page, and changes nothing about accounts, keys or roles, nor anything about the deployment beyond configuration values, bundled data such as the IP-to-country database of UX Analytics and Remote Config, and an optional service listed in FD-009 that stays off until the operator enables it, such as the ClickHouse event store of UX Analytics. An account at an outside service, such as the mail provider an email database sends through, belongs to the team that connects it and is not part of the deployment.

## 16. Risks and Mitigations
- **Permission override confusion:** Feedback-database assignments override inherited project roles and may surprise users. Mitigation: display the effective role and its source wherever access is managed, and never offer overrides for project Admins.
- **Invitation link leakage:** A forwarded invitation link grants access to whoever opens it. Mitigation: single use, short expiry, revocation, and rate-limited redemption.
- **MCP data mutation or exposure:** MCP acts with project Admin authority. Mitigation: authenticate with a revocable server key, enforce project scope, use audit logs, validate destructive operations, forbid editing submissions, and never grant access beyond the matrix.
- **Capability sprawl:** Each database type tempts a bespoke permission or credential. Mitigation: section 25 forbids it; the matrix in 9.6 is the only place a new action may appear.
- **Shared queue contention:** A noisy crash database could delay feedback notifications in the shared delivery queue. Mitigation: per-kind pacing and the new-group-only rule for crashes; a per-kind worker split is the documented upgrade. Email has a queue of its own for messages and shares this one for its announcements only.
- **One-instance ceiling:** In-memory rate limits, in-process workers and the analytics ingest's in-process duplicate check assume one API instance, and analytics one ClickHouse node. Mitigation: documented; a shared store for limits and duplicates, `for update skip locked` on every queue and ClickHouse replication are the upgrade path.
- **Optional services:** a capability behind one can be unavailable while the rest of Inlet runs. Mitigation: `/v1/health` omits the capability until its service is ready, the capability's routes answer `503` with `Retry-After` while the service is down, creating a database of that type explains the step that enables it, erasure works without it (FD-033), the SDK keeps its queue, and the backup of every bundled volume is documented in `docs/DEPLOYMENT.md`.

## 17. Final Product Decisions
> No blocking product questions remain for the MVP requirements baseline. Endpoint naming, token and invitation lifetimes, pixel limits, upload caps, rate-limit values, and other low-level parameters will be finalized in the technical specifications.

**Confirmed product decisions from the product interview**
- Feedback-database role assignments override inherited project roles.
- MCP provides read and write access mirroring the server API.
- Projects use separate publishable client keys and secret server keys.
- Publishable keys are restricted to client flows — feedback collection, crash and analytics ingest, the config fetch, the fetch and report of in-app messages, and a person's own support conversations (FR-082); server keys may use all supported project-scoped operations.
- Platform security rate limits cannot be configured by platform users; the deployment operator may override them (FD-032).
**Decisions on roles, registration and MCP**
- Project Admins hold full authority over their project; database overrides apply only to Creators, Viewers, and users without a project role. A secret server key is equivalent to a project Admin.
- Registration is invitation-only through single-use expiring links; the first Admin is bootstrapped from configuration. The project creator becomes Admin and the last Admin cannot be removed.
- MCP authenticates with a secret server key; per-user MCP is out of scope; finalized submissions are never edited.
**Recommended defaults, adjustable in technical design**
- Invitation links expire after 7 days.
**Decisions on the platform's shape**
- Inlet is a platform of typed databases; capabilities are database types, not products.
- One SDK package for a language, `inlet-sdk`, `inlet-godot` and `inlet_flutter`, with one module per capability and platform adapters, rather than a package per capability.
- The notification queue is shared across database types through a delivery kind.
- Retention is a per-database setting with a per-type default and platform bounds.
- Sentry-protocol compatibility is not a platform goal; capabilities use Inlet-native envelopes.
**Decisions on identity, data and deployment**
- Each SDK holds one identity shared by its modules. The analytics or the config module creates the installation ID; the crash and feedback modules attach the session and user IDs unless told not to, and the installation ID only alongside an enabled analytics client; a config fetch never stores it (FD-016).
- An analytics database may derive the country of an ingest request from its address, and nothing finer; no ingest address is stored or logged.
- The deployment operator may override collection rate limits and the bounds of retention and storage settings; platform users still cannot (FD-032).
- Analytics events are stored and queried in ClickHouse; analytics databases, their settings, memberships, catalog, funnels, cohorts, incidents and erasure records stay in PostgreSQL.
- A capability may depend on an optional service listed in FD-009, shipped in the same `docker-compose.yml` behind a compose profile and replaceable by an external one through configuration; ClamAV (`malware-scanning`) and ClickHouse (`analytics`) are the two. Without its service a capability is off and nothing else changes.
- `/v1/health` lists `analytics` only once its event store is configured and ready (FD-015).
- The operator sets the defaults as well as the bounds of the analytics storage settings, to size a deployment to its machine (FD-032).
- Erasure by installation or user ID is a project-level action, so that a deployment without the event store can still honour an erasure request for its crash reports and submissions (FD-033).
- From Release 13, PostgreSQL changes by added migrations applied at start, which only add, so a deployment keeps its data and can go back to the release before. ClickHouse keeps one baseline migration until the first external installation. The SDK matches the server of its release, with no compatibility path for older servers or modules.

**Decisions on configuration and environments**
- A config database is a fourth database type. A publishable key may fetch the values its active version resolves to for a context, and nothing else; the template, the draft and the versions stay behind a secret key or a signed-in role (FR-082).
- An environment is a project, for every capability. No database keeps environments of its own; a team runs one project per environment and moves configuration between them by export and import. Crash reports and analytics events carry no environment label, so there is one way to keep staging apart and no default that hides data.
- Release numbers name capabilities, not dates. The IP-to-country derivation is built once and shared by analytics and config.

**Decisions on email**
- An email database is a fifth database type. It holds the people a team writes to and everything sent to them, and delivers through a provider the team connects; Amazon SES and Resend are the first two, behind one adapter contract.
- Its state and the counts behind its reports live in PostgreSQL. The event store, when it runs, keeps a copy of its events and nothing depends on that copy.
- It gives nothing to a publishable key and has no SDK module.
- A server key sends one-to-one by default. Writing to many needs a signed-in person, unless an Admin turns on key sending for that email database.
- Inlet does not send its own account mail.

**Decisions on customer support**
- A support database is a sixth database type. It holds conversations, which change, where a submission never does.
- A publishable key lets a person read back what is theirs only with a proof: a secret the server gave the device, or a user token the integrator's backend obtained with a secret key (FD-036).
- It sends and receives email through an email database of the project, and works without one inside the application.
- A server key prepares a reply and does not send it, unless an Admin turns on key replies for that support database.

**Decisions on in-app messages**
- An in-app database is a seventh database type. It uses the targeting and the fetch path of Remote Config, and is not a parameter of it.
- The server decides who a message is for, the device when it appears, and the application how it looks. The server keeps no record of who saw it.
- A server key drafts a message and does not publish it, unless an Admin turns on key publishing for that in-app database.

## 18. Technical Constraints
- Backend runtime: Node.js.
- Web application: React, Tailwind CSS, and shadcn/ui.
- Deployment: Docker-based and suitable for a personal deployment, with persistent volumes.
- Primary database: PostgreSQL 14 or later, version 18 in the bundled configuration, with a bundled local Docker configuration by default and support for an external provider such as Neon through configuration only.
- Object storage: S3-compatible storage with lifecycle-rule support, with a bundled local Docker configuration by default and support for an external S3-compatible service through configuration only.
- Analytics event store: ClickHouse 26.8 LTS or later, one node, required only by UX Analytics and used by Email when present (FD-009): a pinned image in the bundled configuration behind the compose profile `analytics`, with its memory capped, and an external or managed ClickHouse through configuration only. A deployment running the profile needs at least 4 vCPU and 8 GB for the whole stack; one without it keeps the bundled stack on 2 vCPU and 4 GB.
- Source and product documentation live in the GitHub repository.
- Implementation work should use Context7 to retrieve current library and framework documentation.
- SDK: TypeScript, zero runtime dependencies, ESM and CommonJS, Node 18 or later and evergreen browsers.

## 20. Brand
### 20.1 Name
**Inlet.** An inlet is where water flows in. What your applications report — what users say, what breaks, what they do — flows from any client into one place you own, and remote config flows back out. The name is a noun, five letters, and works unchanged as the product name, CLI command, npm package, and MCP server name. "Feedback Collector", the descriptor of Releases 1 to 5, when feedback was the only capability, survives in older documents and the repository's working name.
- Product name: Inlet
- Descriptor: the self-hosted place your apps report to
- Tagline: Hear it. Catch it. Count it. Change it. — one verb for each module: feedback, crash reports, analytics, remote config. From Release 10, a fifth: Answer it, which Customer Support shares.
- Package and CLI: `inlet`
- MCP server: `inlet-mcp`
- Capitalization: "Inlet" in prose, `inlet` in code and commands, never "INLET" or "InLet".
### 20.2 Values
- **Plain.** Forms are simple, answers are JSON, numbers are exact. Every feature must be explainable in one sentence.
- **Yours.** Self-hosted by default, your data, your server, your AI agent. No vendor lock-in, no hidden telemetry.
- **Unsurveilled.** No respondent account, no device fingerprint, no location finer than a country, and no persistent identity the integrator did not ask for: installing the analytics module, or the config module with its installation ID, is that request. Usage profiles exist only where the integrator installs analytics and its users consent. Ask for an email only when you mean it.
### 20.3 Value Proposition
One self-hosted server and one SDK, for JavaScript, for Flutter or for Godot, for your apps' feedback, crash reports, analytics and remote config, joined per user: the feedback a person sends, the crash they hit and what they did before it sit on one page, and the fix that cannot wait for a release is a config change you review, publish and roll back. Your coding agent can read and act on all of it. From Release 10, the people behind those signals can be answered from the same place.
**Audience:** developers and small product teams who want feedback, crash reports, analytics and remote config inside their own product without four vendors, four SDKs and a third party holding their users' data.
**Differentiators:** one identity across the four modules; self-hosted, with everything but analytics on PostgreSQL alone; exact numbers, never sampled; versioned forms and reviewed, versioned config that never break what was collected or shipped; and MCP access so an agent can read and act on everything the interface can.
### 20.4 Logo Brief
*The first mark was a rounded rectangle with a gap in its left edge and an arrow entering through it. It was replaced for two reasons: an arrow entering a box is the universal sign-in glyph and was near-identical to a stock icon library's, and the gap — the only part carrying the idea — closed up below 20 pixels, which is exactly where a favicon lives.*
*The second mark, the depth contours of a bay as three nested lines, was replaced in December 2026: it needed a second drawing below 20 pixels, and at every size it read as a letter U before it read as water.*
- **Mark:** a channel cut into a block of coast from its open edge, and what came in through it held at the head as a dot. Read as a letter, it is an "i".
- **Construction:** one solid shape and one dot in a 32-unit box. No strokes, no gradients, no shadows. The block is ink; the dot takes the accent.
- **Reduction:** none. The same two shapes serve every size down to 16 pixels, so the favicon and the interface carry one drawing, kept in step.
- **Wordmark:** lowercase "inlet" in the UI typeface, set to the right of the mark.
- **Variants:** mark alone, mark plus wordmark, and the inverse for dark backgrounds, where the block is light. Nothing else.
- **Extension:** the same shapes may be redrawn at any size and cropped, until the block reads as a coastline: the sign-in and invitation pages do.
### 20.5 Design Choices
The respondent-facing form is rendered by the client application, so the brand lives in the management UI, documentation, and the reference renderer. The reference renderer ships unbranded and themeable.
- **Palette:** one ink, one channel for each database type. Neutrals are sea-grey, and every primary action is ink rather than a color. The accent is teal for Inlet itself and, inside a database, the hue of its type: ochre for feedback, coral for crash reports, blue for analytics, violet for remote config. Email's hue is magenta and Customer Support's moss green, which is not the green of success and never stands for it; In-App Messages' is olive.
- **Accent:** selection, focus, charts and the mark's dot. It says which kind of evidence is on screen, and never says it alone: the type's icon and name are always beside it. Every hue has its own light and dark value, at 4.5:1 or better as text. The tokens are in `apps/web/src/index.css`.
- **Semantic colors:** one each for destructive, success, and warning, always with words. Chart series take a fixed order of hues checked as a set for color-vision deficiency, and a chart never has two vertical axes.
- **Type:** Hanken Grotesk for interface text, JetBrains Mono for IDs, keys, JSON, and code. Both are served by the deployment, never by a third party.
- **Radius:** 0.5rem for controls, 0.75rem for panels.
- **Dark mode:** first-class, not an afterthought. Every screen is designed in both modes.
- **Density:** compact tables for tabular data. The responses list is deliberately not a table — see section 24 of the Feedback Collection PRD. Submission detail leads with the screenshot, answers beside it, metadata below.
- **Motion:** none beyond shadcn component transitions.
- **Navigation:** a sidebar holds the project and its databases of every type, so a sideways move is one click from any page; Go to (Cmd or Ctrl and K) finds any project or database by name or ID. A page has at most four tabs. A fifth is a sign that configuration is being listed beside work; group it and give the group its own sub-navigation, which never looks like the tabs above it.
- **Width:** pages use the whole window. Extra width buys columns, such as results beside their definition or metadata beside the answers, never longer lines of prose or stretched form fields. Every page works at 390 pixels without scrolling sideways.
### 20.6 Voice
- Second person, present tense, plain words. "Your form is published." not "Form publication successful!"
- No exclamation marks anywhere in the product.
- Error messages name the question or field and say what to do. "Question 3 needs an answer." not "Validation failed."
- Destructive confirmations state what is lost. "This deletes 412 submissions and their screenshots. Exports do not include screenshots."
- Documentation opens with a working example, then explains.

## 23. Notifications
> Written as "Slack Notifications" for feedback databases in the unified PRD and shipped in Release 4. It applies unchanged to every database type: the settings row, the write-only webhook, the exact-origin allowlist, queueing inside the storing transaction, retry with backoff, permanent-error stop, escaping of user-authored text, the test message and the visible outcome. What each type announces, and when, is defined by that type: a feedback database announces every new response with a content level; a crash database announces a new group and a regression, never an occurrence; an analytics database announces a data-health incident opening and resolving and, from Release 15, what happens to an experiment, never an event; a config database announces a publish, a rollback and an unpublish, never a fetch; an email database announces what happens to a sending, a provider or a domain, never a message or a contact; a support database announces a conversation that needs the team, never a note; an in-app database announces a publication, a pause, an end and a hold, never a showing. FD-006 generalizes the delivery row.
### 23.1 Rationale
Feedback that nobody reads is feedback that was not collected. Today a platform user learns a response arrived by opening the management interface and looking, which means the useful cases — reacting the same day, forwarding to whoever owns the area, noticing a spike — depend on somebody remembering to check.
Most product teams already live in a chat tool. A message in the right channel closes the loop at the moment it matters, and for the overwhelming majority of self-hosted deployments that tool is Slack.
This is an addition to how feedback is read, not a change to how it is collected or stored. It introduces no new way for a response to arrive, and no notification may ever affect whether a response is accepted.
### 23.2 Concepts
- **Notification Settings:** the per-feedback-database configuration that decides whether, where and how a new response is announced.
- **Incoming Webhook:** a Slack-issued URL that accepts a JSON message and posts it to a channel. It is a bearer credential: whoever holds it can post to that channel.
- **Content Level:** how much of a response the message carries.
- **Delivery:** one queued attempt to send one notification, retried independently of the submission it describes.
### 23.3 Functional Requirements
**Existence and configuration**
- **FR-155:** Each feedback database may have Slack notification settings that post a message when a new response is stored.
- **FR-156:** Notifications shall be opt-in. They collect and send nothing until a Creator or Admin switches them on, and switching them off shall stop sending without discarding the settings.
- **FR-157:** The webhook URL shall be the only required input. Notifications shall not be switchable on without one, and the platform shall reject a URL whose origin is not among the Slack origins the deployment allows.
- **FR-162:** The webhook URL shall be write-only. No endpoint, export, generated document or log shall return it. The platform shall return only whether one is configured and a masked hint sufficient to tell two webhooks apart.
**What is sent**
- **FR-159:** A notification shall name the feedback database and link to the response in the management interface.
- **FR-160:** A Creator or Admin shall be able to choose how much of a response the message carries: a link only, the answers, or the answers together with a collected email address. The default shall include the answers and withhold the email address. Choosing to include answers shall not include the email address.
- **FR-161:** A Creator or Admin shall be able to set the message heading, and optionally the destination channel, the posting name and the icon.
- **FR-171:** The platform shall never send the observed IP address, the supplied client context, or the installation, session or user ID of the SDK identity to Slack at any content level.
- **FR-166:** Text a respondent authored shall be neutralised before it is sent, so that an answer cannot notify a Slack workspace, address a Slack user, or render as a link with chosen text. A heading written by a platform user is exempt, because they own the destination.
**Delivery**
- **FR-158:** A notification shall be queued only for a newly accepted submission, in the same transaction that stores it. A replayed finalization shall queue nothing, and switching notifications on shall not announce responses collected before that moment.
- **FR-164:** Notification delivery shall never affect whether a submission is stored, what a client receives, or what a respondent sees. A failure to queue or send shall be recorded, never surfaced to a respondent.
- **FR-165:** Delivery shall be retried with backoff for a transient failure, including a timeout, a network failure, a server error and being rate limited. Delivery shall be abandoned without further attempts for a failure only a person can fix, including a deleted webhook, a missing or archived channel, and a rejected payload.
- **FR-172:** Deleting a submission, a feedback database or a project shall remove any notification still queued for it. A response deleted before its notification was sent shall not be announced.
**Operation**
- **FR-168:** A Creator or Admin shall be able to send a test message on demand and see immediately what Slack said about it. A test message shall carry placeholder content and never a real response.
- **FR-169:** The outcome of the most recent delivery, and how many notifications were abandoned, shall be visible to a Creator or Admin.
- **FR-167:** Notification settings shall be readable and writable through the API and MCP under the same permissions as the form draft. Setting the webhook URL shall additionally require a signed-in user rather than an API key.
- **FR-170:** The management interface shall present the webhook URL as the single required input, explain how to obtain one, and state which personalization fields a Slack app webhook ignores.
### 23.4 Data Model
**10.15 Notification Settings**
- Feedback database ID (primary key)
- Enabled
- Webhook URL (write-only)
- Content level
- For a database type whose messages are of several kinds, which of them are on. An analytics database switches each of its own (`analyticsKinds`): data-health incidents, and the four of Experiments EX-070
- Message heading, channel, posting name, icon
- Last delivery time, last error time, last error
- Created at, updated at
**10.16 Notification Delivery**
- ID
- Submission ID
- Feedback database ID
- Status: pending, sent or failed
- Attempts, last error, next attempt time, sent at
- Created at
A delivery holds identifiers only. The message is composed when it is sent, from the response as it stands then.
### 23.5 Business Rules
- Notification settings belong to exactly one feedback database and are removed with it.
- A notification describes a response; it never carries authority over one. Nothing about notifications may change what is asked, validated or stored.
- The content level in force when a notification is sent is the one that applies, not the level in force when the response arrived.
- A notification may be delivered more than once in the event of a crash between a successful send and its record. A duplicate message is acceptable; a lost notification is not.
- Slack retains any message delivered to it. Deleting a response in the platform does not remove a message already sent, and the platform shall say so where the content level is chosen.
- Notification volume is paced to respect Slack's published limit of one message per second per channel.
### 23.6 Credential Matrix Additions

| Resource and action | Publishable key | Secret server key | Signed-in user |
| --- | --- | --- | --- |
| Read the notification settings | No | Yes | Creator or Admin |
| Change the message and its wording | No | Yes | Creator or Admin |
| Set the webhook URL | No | No | Creator or Admin |
| Send a test message | No | Yes | Creator or Admin |

The webhook URL is withheld from a secret server key deliberately. Such a key can already read and export every response, so this is not a restriction on access. But a webhook installed with a key would keep delivering after the key was revoked, which turns read access into persistence.
### 23.7 Acceptance Criteria
- A feedback database has no notification settings until someone looks, and they are created switched off.
- Switching notifications on without a webhook URL is refused with a structured error naming the field.
- A webhook URL whose origin is not allowed is refused with a message saying what a correct one looks like.
- A saved webhook URL is not returned by the settings endpoint, the submissions endpoints, an export, the generated API document, or the recorded error of a failed delivery.
- A new response through the client API and a new response through a hosted form each produce exactly one notification.
- Repeating a finalization produces no second notification. A response rejected by validation produces none.
- Switching notifications on for a feedback database that already holds responses produces none.
- A response whose answers contain Slack mention syntax arrives in the channel with that syntax neutralised.
- With the content level set to a link only, no answer text appears in the delivered message.
- With the default content level, answers appear and a collected email address does not.
- Slack refusing, timing out or being unreachable leaves the response stored and the client's result unchanged, and the failure is visible to a Creator or Admin.
- A deleted webhook is reported after one attempt rather than retried repeatedly.
- Deleting a response before its notification is sent results in no message.
- A test message reaches the channel, carries placeholder content, and reports Slack's verdict immediately.
### 23.8 Release Plan
**Release 4 — Notified.** Goal: a platform user learns that a response arrived without opening the platform, and can tell at a glance whether the integration is working.
Includes the notification settings, the content levels, the personalization fields, queued delivery with retries, the test message, and the visible delivery outcome.
Beyond Release 4: notification destinations other than Slack, a digest instead of a message per response, filters so that only some responses notify, and threaded replies from the channel back into the platform.

## 25. Typed Databases and Shared Capability Surface
- **FD-001:** A project shall hold databases of type `feedback`, `crash`, `analytics`, `config`, `email`, `support` or `inapp`. The type is fixed at creation and shown wherever the database is named.
- **FD-002:** Every database type shall provide the same shared surface: stable ID, name, rename, database-level memberships and invitations, notification settings, export, deletion impact, deletion with warning and export offer, asynchronous purge of stored objects, rate limits on its client endpoints — its collection endpoints, the fetches of config and in-app messages, or a person's own conversations — that platform users cannot configure (FD-032), and MCP tools for every permitted operation.
- **FD-003:** The project page and the database switcher shall list databases of every type, grouped by type, and shall move between them without returning to the project.
- **FD-004:** Retention shall be a per-database setting, with a default per type and platform bounds. Feedback defaults to indefinite. Each capability PRD states its default and bounds. A type whose records do not grow with use may keep them for the database's life without a setting, as config versions are kept (Remote Config RC-004).
- **FD-005:** One purge path shall serve every type. A capability enqueues storage keys in the deleting transaction and never deletes objects inline. A capability whose records live outside PostgreSQL records them for removal in the deleting transaction in the same way, and its worker removes them with retries (UX Analytics AN-004).
- **FD-006:** A notification delivery shall carry a `kind` naming the event it announces and exactly one source identifier for that kind. The worker renders the message at send time from the source as it stands then. Adding a kind adds a renderer, never a queue.
- **FD-007:** Invitations and memberships shall accept exactly one scope: a project or a database of any type. The effective-role calculation is unchanged: project Admin wins, then the database assignment, then the project role.
- **FD-008:** Deletion impact shall be reported per type in the type's own units before a destructive action, and the warning shall state what the export does not contain.
- **FD-009:** A capability shall not introduce a credential type, a role or a notification destination, and shall not require a deployment service beyond PostgreSQL and S3-compatible storage. It may depend on an optional service that the bundled Docker configuration ships behind a compose profile and that an operator may replace by an external one through configuration only, provided that the service is listed here, that what it serves is off until an operator configures it, and that nothing else depends on it unless an operator chooses so. Another capability may use a listed service when it runs, to add something it does without otherwise. Nothing depends on one unless an operator chooses so, as requiring malware scanning makes uploads wait on ClamAV, so that by default Inlet runs unchanged without it or while it is down. The optional services are ClamAV, behind the profile `malware-scanning`, which scans uploaded attachments (Feedback Collection), and ClickHouse, behind the profile `analytics`, which stores and queries analytics events (UX Analytics section 9.4) and, when it runs, a copy of the events of Email, which works without it (Email EM-105); from that store In-App Messages reads goals, comparisons, estimates and one kind of audience, and works without them (In-App Messages IM-002). An account at an outside service that a platform user connects to a database, such as a mail provider, is not a deployment service. A need for another service, or for a listed service to serve anything else, is a change to this page first.
- **FD-034:** A database type may offer **outbound webhooks**: signed requests that hand its events to the team's own programs. They are not notifications, which address people and go to Slack alone. The type's PRD names the events and their data; the rest is the same for every type:
	- An endpoint has a name, an HTTPS address, the events it receives and a secret, ten endpoints at most per database. Its origin shall be among those the operator lists in `INLET_WEBHOOK_ORIGINS`, which is empty by default; without it the interface explains the variable. The origin is checked when the endpoint is saved and again before every request, and no redirect is followed. Plain HTTP is accepted to the machine itself only. A server key cannot create an endpoint or change its address, for the reason of section 23.6.
	- A delivery is queued in the transaction that records its event and sent by a worker, never on the path of a request. It is a `POST` of `{id, event, occurredAt, databaseId, data}` with the headers `Inlet-Webhook-Id`, `Inlet-Webhook-Timestamp` and `Inlet-Webhook-Signature`, an HMAC-SHA256 of the ID, the timestamp and the body. The ID stays the same across attempts, so that a receiver can drop repeats; order is not promised.
	- An answer of 2xx within eight seconds is success. Anything else is retried with backoff, eight times over about 24 hours. An endpoint that has failed for three days is disabled and announced. While an endpoint is paused or disabled its events wait, 30 days at most; a test and a delivery sent again leave all the same. A delivery sent again keeps its ID. A server key cannot resume an endpoint.
	- The secret is shown once and can be rotated, both the old and the new one signing for 24 hours. An Admin can send a test, read the deliveries of the last 30 days with their status, time and the first 500 characters of the answer, and send one again.
- **FD-035:** A secret that Inlet must present to an outside service, or sign with — a provider's credential, a webhook's secret —, shall be encrypted in PostgreSQL with a key the operator supplies in `INLET_ENCRYPTION_KEY`, so that a copy of the database alone does not give it away. The key is 32 random bytes, refused when it is not 32 bytes, or is an example or a passphrase; it may be missing, since it is needed only to store such a secret, which without it is refused with `encryption_key_missing`, and the rest of Inlet runs. It can be rotated by supplying the old and the new one together. Such a secret is write-only: no answer, export, log or error carries it, only a hint that tells two apart, and only a signed-in Admin sets it. The Slack webhook URL of section 23 keeps its own rule.
- **FD-036:** A client flow that lets a person read back what concerns them shall demand a proof of who they are beside the publishable key, since the key is public and a user ID can be guessed. The proof of a user ID is a **user token**: the integrator's backend, which knows who is signed in, asks for one with a secret key through `POST /v1/projects/{id}/user-tokens`, giving the user ID and optionally an address and a name of at most 100 characters, and hands it to the application. It is valid one hour by default, from five minutes to 24 hours, for the client flows of the project that accept one, and names the user ID, the address and the name it was given, which the capability then treats as vouched for by the backend: the user ID is proven, the address is only as sure as the product that gave it. The user ID follows Foundations FD-016 and is refused when it is a placeholder (UX Analytics AN-016). A token is signed under a secret of the project that no endpoint returns, kept as that of UX Analytics AN-017 is, and is not stored; it is sent in a header and never logged. Revoking the key that obtained it does not end it before its time; a signed-in project Admin can end all of a project's tokens at once, through `POST /v1/projects/{id}/user-tokens/revoke`, which draws a new secret. A token gives no authority over the project, and none to a request that lacks a key of the same project.

## 26. SDK Packaging and Conventions
- **FD-010:** Inlet shall ship one TypeScript SDK, `inlet-sdk`, with subpath entries per capability that a client takes part in (`inlet-sdk/crash`, `inlet-sdk/feedback`, `inlet-sdk/analytics`, `inlet-sdk/config`, from Release 13 `inlet-sdk/support` and from Release 14 `inlet-sdk/inapp`) and per platform adapter (`node`, `browser`, `electron`, `react-native`). A capability's bare entry runs in any runtime that has `fetch`. A React Native adapter takes React Native's modules and storage as parameters and imports nothing. Email has no module: an address accepted from a client could subscribe a stranger, so its operations take a server key (Email EM-013). Published unscoped: the `@inlet` scope on npm belongs to an unrelated party, so the scoped name the earlier drafts assumed was never available. From Release 16 Inlet shall also ship `inlet-godot`, an addon for Godot in GDScript with the same modules, which uses the same routes and keeps the same promises. From Release 17 it shall ship `inlet_flutter`, a package for Flutter in Dart, on the same terms. The SDK requirements of each capability hold for all three, except where the page of the Godot or of the Flutter SDK says otherwise and why, and a capability that adds or changes a client module does so in all or says why not. The rules that `inlet-sdk` shares with the server are checked in the other two against examples the shared code writes (Godot SDK GD-100, GD-105, Flutter SDK FL-100, FL-104).
- **FD-011:** The SDK shall be configured once with a base URL and a publishable key, and each module shall name the database it targets. A secret key shall be refused by the SDK at initialization.
- **FD-012:** The SDK shall have one transport shared by every module: a persistent offline queue (disk on Node and Electron, IndexedDB in browsers, an injected store on React Native, `user://` in Godot, the application's support folder or `localStorage` in Flutter), replay on start, exponential backoff on transport failure, a hard stop on `429` that honours `Retry-After` before replay resumes, at least 100 ms between replayed requests, and no retry of an individual event the server has answered. Size limits are enforced before an event is queued. Each module sets its own batch size and queue bound — 50 reports and 200 queued for crashes, 20 pending submissions for feedback, 50 events and 1,000 queued for analytics, 20 pending messages for support, 200 moments for in-app messages — and a `429` pauses only the module and route that received it. The config module reads rather than sends: its fetch uses the transport's timeouts, backoff and `429` pause, and has no queue (Remote Config RC-121).
- **FD-013:** The SDK shall have zero runtime dependencies, ship ESM and CommonJS with type declarations, support Node 18 or later and evergreen browsers, and be versioned independently of the server. `inlet-godot` shall have no dependency and no native library, support Godot 4.5 or later, and have a version of its own (Godot SDK GD-001, GD-103). `inlet_flutter` shall have no native code of its own, depend on three packages of the Dart and Flutter teams alone, support the Flutter releases of the last twelve months, and have a version of its own (Flutter SDK FL-001, FL-002, FL-102).
- **FD-014:** Nothing the SDK sends automatically may contain content the integrator did not name in the capability's envelope. Each module documents its allowlist and exposes a `beforeSend` hook for redaction, except the config and the in-app modules, whose requests carry only the context Remote Config section 9.2 names, the attributes the integrator passes and, for the second, what In-App Messages section 9.2 names. The identity of FD-016 is part of every module's allowlist, under the rules stated there.
- **FD-015:** A route a publishable key may call — a collection route, or the config fetch — may answer cross-origin requests, with a wildcard origin, credentials off and `Retry-After` exposed, because the browser adapters of the SDK run on the integrator's origin and a publishable key was always meant to travel in public code. Nothing else answers cross-origin: not the management interface, not a route a secret key reads, not the hosted form routes. The set of open routes is enumerated in one place in the API and pinned by a test, and widening it is a change to this page first. The set is crash ingest, analytics ingest and the config fetch, the last two matched by method as well as path, the health probe, and the four feedback collection routes (retrieve the published form, create an intent, upload or release an attachment under it, finalize) and, from Release 13, the client routes of support databases, matched by method as well as path, with their two proof headers allowed (Customer Support section 7.1), and, from Release 14, the fetch and the report of in-app messages. `/v1/health` names what the deployment serves — `feedback`, `crash`, `mcp`, `config`, `email`, `support`, `inapp`, and `analytics` only once its event store is configured and ready (FD-009) — so that the analytics and config modules wait for their capability.
- **FD-016:** An SDK shall hold one identity per application, shared by every module, by the rules below, which are written for `inlet-sdk`; `inlet-godot` follows them where its own page does not say otherwise, as for the sessions of a game (Godot SDK GD-020 to GD-025), and so does `inlet_flutter` (Flutter SDK FL-020 to FL-026): a **session ID**, a **user ID** and, once the analytics or config module has created one, an **installation ID**. The installation ID is a random UUID that the analytics module creates in device mode at its first enable, or the config module in device mode at its first fetch unless initialised with `installationId: false` (Remote Config RC-119), whichever comes first, the other adopting it; it is kept until `forget`, and never derives from the device, the network or the user. Both IDs are sent as lowercase dashed UUIDs. The session ID is a random, time-ordered UUID that rotates after a period without activity, 30 minutes by default, after 24 hours, and at each process start outside browsers; activity in any module extends it. While an analytics client is enabled in a browser, the session is shared by every tab of an origin and rotates under a Web Lock; where Web Locks are unavailable the next session ID is derived from the previous one, and is then not time-ordered (UX Analytics AN-229). The user ID is set once for every module, by any module's `setUser` or `setUserId`, and lives in memory. Unless initialised with `identity: false`, the crash and feedback modules attach the session ID, the user ID when one is set, and the installation ID only while an analytics client of the same application is enabled, which they decide by that state and never by an installation ID being present. Identity is written to the device only while an analytics client is enabled: without one, the session ID lives in memory, rotating as above, a new process or page load begins a new one and no two tabs share it; while analytics is disabled the only value it writes is its opt-out choice. The config module is the one exception: it writes the installation ID, and no other identity, so that its rollouts stay stable from one launch to the next, and holds it apart from the installation ID the crash and feedback modules attach (Remote Config RC-119). A config fetch is not activity: it neither starts nor extends a session. It is written where a crash's fatal path can read it synchronously — `localStorage` in browsers, a file on Node and in the Electron main process — and on React Native it is kept in memory and written through to the store injected into the analytics or config module, while crash flags are written to the crash module's store on its fatal path, synchronously only when that store is. It is kept under one key that every module reads, so that each module finds the installation ID another created: modules sharing an identity must be given the same persistence directory on Node and the same store on React Native, which the documentation of each module says first. Electron renderers hold no identity; the main process supplies it. `forget` removes the installation ID, the session ID and pending crash flags, and the installation ID from reports and submissions still queued; a config module creates a new installation ID at its next fetch. The support module attaches the identity as the crash and feedback modules do, and stores one thing of its own: the participant secret the server gave the device, written only once the person has written, because without it they could not read the answer. It is not part of this identity, is attached to nothing another module sends, and leaves with the support module's own `forget` or a sign-out (Customer Support SU-165). The in-app module creates no installation ID: it sends the one an enabled analytics client or the config module holds, never stores it, and keeps on the device only which messages were seen, when the last one was, and a session of its own (In-App Messages IM-098, IM-099).

## 27. MCP and Rate-Limit Conventions
- **FD-020:** MCP shall authenticate with a secret server key and act with project Admin authority within one project. Per-user MCP is not supported.
- **FD-021:** MCP shall expose one tool per permitted HTTP operation, and nothing that the HTTP API does not offer to a secret key. One tool may stand for the same operation on several kinds of resource. A capability with many tools may list them only for projects that have a database of its type (Email EM-155). Each capability lists its tools in its PRD, and every reading or state-changing feature its interface offers shall have a tool. Two things a secret key may do have no tool, because they act as a person: obtaining a user token (FD-036), and adding to a support conversation what a person said elsewhere (Customer Support SU-074).
- **FD-022:** A destructive tool shall demand that the caller echo the exact name, address or identifier of what it destroys, and shall fail with `confirmation_mismatch` otherwise.
- **FD-023:** A failed tool call shall carry the stable error code of the underlying API error in its message.
- **FD-024:** MCP shall not accept binary bodies. Uploads stay on the HTTP API.
- **FD-025:** The MCP endpoint of FR-126 shall be stateless: no session identifier, and every call answered with a JSON body rather than a held-open stream. A tool call made through it shall travel the platform's own HTTP layer, meeting the same routing, authentication and validation an external caller meets, so that FR-123 holds by construction on both transports.
- **FD-030:** Collection endpoints shall be rate limited per credential over short and hourly windows. Where a capability defines a fingerprint for what it collects, it shall also limit per credential and fingerprint. Exceeding a limit returns `429` with `Retry-After`. A capability whose clients are a fleet sharing one publishable key may count its limits in the items it collects rather than in requests, and be exempt from the per-key request ceiling; analytics ingest does (UX Analytics AN-020). The config fetch, which collects nothing, is limited in the same way in fetches, per credential and per installation, and is exempt from the per-key request ceiling too (Remote Config RC-046). The fetch and the report of in-app messages follow the same rule (In-App Messages IM-077, IM-079).
- **FD-031:** Rate-limit state is in memory on one API instance today. A shared store is the documented upgrade path and changes no contract.
- **FD-032:** The deployment operator may override, through environment variables, the rate limits of every collection route and of the config fetch, the per-address ceiling of analytics ingest and the config fetch, the bounds of every database type's retention and storage settings and of a config database's refresh interval, the defaults of the analytics storage settings, the analytics limits — the number of analytics databases, that of experiments and of those running, the event-name limit and its hourly allowance of new names, and the param-key and category limits — the number of analytics query slots and the time, memory and thread limits of an analytics query, the funnel trend's own time limit included, the limits of Email on its records, its transactional route, its public pages and its event history, the limits of Customer Support on its records and its client routes and the bounds of its retention, the limits of In-App Messages on its records and its client routes and the bounds of its refresh interval, and the bound within which erased events leave the event store's files, within hard limits the platform sets and documents in one table in `docs/DEPLOYMENT.md`. Platform users cannot change them. The name of a trusted proxy's country header, the IP-to-country database the platform bundles (UX Analytics AN-033, Remote Config RC-045), and the address and memory cap of the analytics event store (FD-009) are deployment configuration too.
- **FD-033:** A project Admin, and a database Admin for the databases they administer, shall be able to erase an installation ID, a user ID or an email address across a project — from the project's settings, through `POST /v1/projects/{id}/erasures/preview` and `POST /v1/projects/{id}/erasures`, and through the MCP tools `preview_erasure` and `erase_identity` — whether or not the deployment runs the analytics event store. The preview lists, for every database the actor administers where the ID or the address may be, what the erasure would delete; the erasure deletes what the actor selects, demands the exact ID or address repeated (FD-022), and is recorded with its actor, time and counts and without the ID or the address. An address is looked for in email and support databases only; when it belongs to a contact with a user ID, the preview offers to erase that ID everywhere. What it deletes is specified per type: in crash databases by Crash Reports CR-047, in feedback databases as an individual submission deletion does (Feedback Collection FR-064A), in analytics databases by UX Analytics AN-183 to AN-185, and in config databases, which hold an ID only where a team wrote it into a rule, by Remote Config RC-100, in in-app databases, for the same reason, by In-App Messages IM-086, in email databases by Email EM-145 and EM-146, and in support databases by Customer Support SU-142. While the event store is unreachable, the preview and the erasure cover the other databases and name the analytics databases they could not reach, to be erased once it answers.

## 28. Platform Release Timeline
| Release | Capability | Content | Status |
| --- | --- | --- | --- |
| 1 — Solo | Feedback | Single Admin, projects, keys, builder, publish, intents, uploads, JSON export, Docker | Shipped September 2026 |
| 2 — Team | Foundations + Feedback | Invitations, roles at two scopes, draft revisions, rollback and unpublish, CSV, MCP, malware scanning | Shipped September 2026 |
| 3 — Shareable | Feedback | Hosted forms with branding, slugs, embedding | Shipped September 2026 |
| 4 — Notified | Foundations | Slack notifications: settings, queue, retries, test message | Shipped September 2026 |
| 6 — Crash Reports | Crash | Crash databases, ingest, grouping, groups UI, new-group and regression notifications, MCP, `inlet-sdk/crash` with node, browser, electron and react entries | Shipped September 17, 2026, see the Crash Reports PRD |
| 7 — SDK | Feedback + Foundations | `inlet-sdk/feedback` with node, browser, electron and react entries (Feedback Collection PRD section 25), FD-015 cross-origin collection routes, npm publication of `inlet-sdk` with both modules | Shipped September 18, 2026, see section 25 of the Feedback Collection PRD |
| 7.1 — Remote MCP | Foundations | The MCP tools served over Streamable HTTP at `/v1/mcp`, authenticated by a secret server key (FR-126, FR-127, FD-025) | Shipped September 22, 2026 |
| 8 — UX Analytics | Analytics + Foundations + Crash + Feedback | Analytics databases, ingest, Overview, Events, Funnels, Cohorts, Users, data health, MCP; `inlet-sdk/analytics` with browser, node, electron and react-native entries; the shared SDK identity (FD-016); React Native adapters for crash and feedback; the ClickHouse event store behind the compose profile `analytics`. See the UX Analytics PRD | Shipped September 27, 2026 |
| 9 — Remote Config | Config + Foundations | Config databases, parameters and conditions, draft, publish, rollback and history, preview, the fetch route, splits, country derivation, MCP; `inlet-sdk/config` with browser, node, electron and react-native entries. See the Remote Config PRD | Shipped September 27, 2026 |
| 10 — Email | Email + Foundations | Email databases, contacts, lists and consent, suppressions, segments, templates, transactional messages, the message queue and log, the Amazon SES, Resend and test connections, domains, tracking, deliverability, outbound webhooks (FD-034), stored credentials (FD-035), MCP. See the Email PRD | Shipped December 24, 2026 |
| 11 — Newsletters and Campaigns | Email | Newsletters with public pages, campaigns in waves, tests, holdouts, custom events and goals. See the Email PRD | Built December 26, 2026, not released yet |
| 12 — Flows and Signals | Email + Feedback + Crash + Analytics | Flows, product events as triggers, audiences from crashes and feedback, replies and questions that become submissions. See the Email PRD | Specified |
| 13 — Support | Support + Foundations + Email + Feedback + Crash + Analytics | Support databases, conversations from the application and by email, the inbox, context, notes, saved replies, figures, ratings, webhooks, MCP; user tokens (FD-036); `inlet-sdk/support` with browser, node, electron and react-native entries. See the Customer Support PRD | Two stages built December 26, 2026, not released yet: the application channel, the inbox, user tokens, MCP, the SDK module; the context panel and links to crash groups |
| 14 — In-App Messages | In-App + Foundations + Feedback + Crash + Analytics | In-app databases, prompts and a feed, audiences from context, crashes, feedback and usage, triggers, frequency and pacing, question prompts, goals and holdouts, MCP; `inlet-sdk/inapp` with browser, node, electron and react-native entries. See the In-App Messages PRD | Specified |
| 15 — Experiments | Analytics + Config | Experiments that measure a split: enrolment, metrics, planning, the balance check, verdicts true at every look, guardrails, decisions, MCP. No SDK change. See the Experiments PRD | Specified |
| 16 — Godot SDK | Foundations + Crash + Analytics + Config + Feedback + Support | `inlet-godot`, an addon for Godot 4.5 or later with the five modules of `inlet-sdk`, the examples that keep both alike, a demo project, and snippets in the interface. No server change. See the Godot SDK PRD | Specified |
| 17 — Flutter SDK | Foundations + Crash + Analytics + Config + Feedback + Support + the examples of 16 | `inlet_flutter`, a package for Flutter 3.41 or later on its six platforms, without native code of its own, with the five modules of `inlet-sdk`, an example application, and snippets in the interface. No server change. See the Flutter SDK PRD | Specified |

Release numbers name capabilities, not dates.

Release 5 — Reviewed (the response as the row, per-reader read markers, four-tab navigation, database switcher) shipped in September 2026 between Releases 4 and 6 and is specified in section 24 of the Feedback Collection PRD.

Release 6 also carries the Foundations changes FD-001 to FD-031: typed databases in the project page and switcher, a third membership scope, the delivery kind, and the retention setting.
