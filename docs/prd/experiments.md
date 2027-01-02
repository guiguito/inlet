# Inlet — Experiments PRD

## Document Status
**Status:** Built in January 2027, not released yet. Release 15 (section 15).
**Product:** Inlet — Experiments, a part of UX Analytics that reads the splits of Remote Config
**Language:** English
**Foundations:** Accounts, roles, keys, notification plumbing, export, deletion, deployment, brand, the project's erasure (FD-033) and MCP conventions are on the Foundations PRD and are not repeated here.
**Sources:** the product owner's request of December 24, 2026 (section 14), the competitor research in Appendix A, the simulation of Appendix B.4, and the Inlet codebase and PRDs.
**Notion page:** https://app.notion.com/p/440d33dfffca8156b3ecf1bf64fe629b
**Repository mirror:** `docs/prd/experiments.md`
**Last revised:** January 2, 2027

> **Positioning in one line.** Say whether the variant is better, or that nobody can tell yet. Inlet already gives people their variant and counts what they do; Experiments adds the one honest sentence at the end. It is not Statsig or Optimizely: one method, one primary metric, no settings that let a team choose the answer it likes.

## 1. Summary
Remote Config divides installations or users among named variants (RC-022), and the config module writes each person's variant on their analytics events (RC-129). A team can already split a funnel by variant (UX Analytics AN-087), and is told that the split is descriptive. It then looks at two percentages every morning until one looks better, and ships it. That habit finds a winner about one time in three where there is none (Appendix B.4).

An **experiment** is a record in an analytics database: which split or application-made test it reads, what it hopes to improve, what it must not harm, and since when it runs. Inlet enrols each unit once, follows it for the same length of time, checks that the variants received the shares they should have, and shows for each metric the difference with an interval that stays true however often it is looked at. Then it says one of four things: better, worse, no difference that matters, or too early to tell.

It adds no database type, no SDK module and no work for an application that already uses the config and analytics modules. It needs the event store, as UX Analytics does.

## 2. Problem
The two halves of an experiment are in Inlet and do not meet. Remote Config assigns and does not measure. UX Analytics measures and gives no verdict. Between them the team does the work that goes wrong: it includes people who never saw the change, compares people followed for three weeks with people followed for a day, stops on a good morning, does not notice that one variant crashes at launch and so reports less, and forgets which split is still running a year later.

An agent makes this worse. Asked "is the new paywall better?", it reads two shares from a funnel and answers.

## 3. Goals and Non-Goals
### 3.1 Goals
- Turn a split into a measured experiment in under a minute, without a line of code.
- Give a verdict that is right at least 95 times in 100 when there is nothing to find, however often the page is opened.
- Say "too early to tell" as plainly as "better", and say when to come back.
- Refuse to conclude from data that cannot be trusted, and say why.
- Watch what must not get worse, crash-free use first.
- Keep what was decided, by whom and on what evidence, for as long as the database.
- Give an agent the same sentence a person reads, not only the numbers.

### 3.2 Non-Goals
- Assigning variants. Remote Config does, or the application itself (EX-011).
- A choice of statistical engines, Bayesian results, adjustable confidence, variance reduction from earlier behaviour, and multi-armed bandits. One method that a team can explain; the others are in section 14 with what would justify them.
- Mutually exclusive experiments, layers, factorial analysis and long-term holdouts across experiments.
- Experiments whose unit is a company, a page view or a session.
- Stopping an experiment, or shipping a variant, by itself.
- Metrics computed outside Inlet, imported figures, ratios of two metrics, and the time to an event.
- Email's tests of two versions and In-App Messages' holdouts, which have their own pages; the second uses the arithmetic of Appendix B.

## 4. Concepts
- **Experiment:** A record of an analytics database, with an ID prefixed `aex_`, that measures one experiment key.
- **Experiment Key, Variant:** As in UX Analytics: the key and the value events carry in their experiment map.
- **Control:** The variant the others are compared with.
- **Run:** One uninterrupted period of measure, under one set of variants and weights. An experiment has one run at a time, and keeps the earlier ones.
- **Unit:** What is enrolled: an installation or a user ID, as the split assigns.
- **Assignment:** The first event of a unit, in the run, that carries the experiment key with the variant the run's draw gives it (EX-012).
- **Activation Event:** An optional event that marks when a unit reached what the experiment changes. Without one, assignment is enough.
- **Enrolment:** The moment from which a unit counts: its assignment, or its first activation event at or after it.
- **Window:** How long each unit is followed after its enrolment. The same for every unit and metric of a run.
- **Matured Unit:** A unit whose window has closed. Only matured units enter a result.
- **Metric:** What is compared: a share of units, a mean per unit, or a crash-free share.
- **Primary Metric:** The one the experiment is judged by. **Secondary Metrics** are read for understanding. **Guardrails** must not get worse.
- **Smallest Difference That Matters:** The change of the primary metric, relative to control, under which the team would not care.
- **Planned Size:** The matured units needed to see that difference, four times in five, given for each variant by its weight.
- **Verdict:** The sentence the page and the tools give.
- **Balance Check:** The test that the variants received units in the shares their weights say.

## 5. Primary User Journeys
### 5.1 Measure a Split
1. A Creator has published the split "Paywall copy": `control` and `annual_first`, half each (Remote Config 5.5). On the split they press Measure this split.
2. They pick the primary metric, "did `subscription_started` within 7 days", say that a fifth more is what would matter, and choose `paywall_viewed` as the activation event. Crash-free is already a guardrail.
3. The page answers: "At the last 28 days' pace, 640 people a day see the paywall and 5% subscribe. You need 13,900 in each variant: about 53 days." They accept two fifths instead: "3,800 in each, about 21 days". They start.

### 5.2 Look Every Morning
1. On day 12 the variant is ahead by 30%. The page says: "Too early to tell. 960 of 3,800 people in each variant have been followed for 7 days. Come back in 9 days."
2. On day 21 it says: "Better. `annual_first` brings between 5% and 85% more subscriptions than control." The Creator presses Decide, chooses to ship, and writes one line of reason.
3. A draft waits in the config database with the variant at 100%. They review and publish it there.

### 5.3 Data That Cannot Be Trusted
1. An experiment on onboarding shows the variant far ahead. Above it, in the place of the verdict: "Do not read this result. `new_flow` received 4,120 people and `control` 4,890, and equal shares were expected. People are missing from one variant."
2. The page lists the usual causes, the first checked for them: the variant's crash-free share is 91%.
3. They fix the crash, publish, and start a new run.

### 5.4 The Agent Loop
1. A developer asks their agent whether to keep the new checkout. The agent calls `get_experiment_results`.
2. It answers with the verdict: too early to tell, 2,100 of 7,600, back in nine days; no guardrail harmed.
3. Asked to "just look at the numbers", it repeats that the interval still holds zero.

### 5.5 Clean Up
1. The list shows "Paywall copy", decided 60 days ago, whose split is still in the config template at 100%.
2. The Creator opens it, gives the parameter the winning value as its default in the draft, deletes the split, and publishes.

## 6. Functional Requirements
### 6.1 Experiments
- **EX-001:** A Creator or Admin of an analytics database shall be able to create an experiment there, with a name, a **hypothesis** of at most 500 characters, a source (EX-010, EX-011), a control, a unit, which is the split's where there is one, an optional activation event, a window, a primary metric with its smallest difference that matters, up to 5 secondary metrics, up to 5 guardrails, each metric with the direction wished for it, optional population filters (EX-016) and a longest duration. Where less is wished for, the smallest difference is under 100%, since nothing goes down by more than all of it.
- **EX-002:** An experiment shall be `draft`, `running`, `ended` or `decided`. Starting it begins a run. Ending it by hand or by its longest duration stops enrolment and lets the units already enrolled mature. The changes of state are these and no other:

| From | Act | To |
| --- | --- | --- |
| `draft` | Start | `running`, with run 1 |
| `running` | End, or EX-033, EX-041, EX-025 | `ended` |
| `running`, `ended` | Decide | `decided`; a running one is ended first |
| `ended`, `decided` | Start | `running`, with a new run; earlier runs keep their results and their decision |

A decision belongs to the run it was taken on, with the figures and the ranges of that moment. Archiving is a mark that hides an experiment from the list, can be taken off, and is refused while it runs.
- **EX-003:** Once a run has begun, its source, control, unit, activation event, window, filters, primary metric, direction, smallest difference, guardrails and longest duration shall be fixed, with the variants and weights of an application-made test. Changing one shall need a new run, and the dialog says why: a rule chosen after seeing the data finds what it looks for. The name, the hypothesis and the secondary metrics stay editable, a secondary metric added during a run being measured on the units that mature afterwards, with its own number of units, and marked so. One taken out ends and keeps its figures, or leaves the run where it has none, and a run holds 20 metrics in all. When a new run changes the primary metric after another was seen, the dialog recommends Reshuffle with a new experiment key, which the page offers to write in the config draft together, because the same people would show the same chance again.
- **EX-004:** A database shall hold at most 500 experiments, 20 of them running, bounds the operator may change (Foundations FD-032). The analytics event bound of five experiments a unit stays (UX Analytics section 9.1).
- **EX-005:** An experiment key shall have one running experiment at a time in a database. Starting a second is refused with `experiment_key_in_use`, naming the first.
- **EX-006:** Deleting an experiment shall delete its runs, enrolments and results, and touch neither the events nor the split. It demands the exact name and is refused while it runs. Deleting the analytics database deletes its experiments; the impact names those running.

### 6.2 Source and Enrolment
- **EX-010:** From a split of a config database of the same project that its author can read, the experiment shall take the experiment key, the variants, the weights and the unit of the active version. Starting is refused when the split is not in the active version (`experiment_source_missing`), or has a variant of weight 0, which nobody would receive (`experiment_invalid`). The first variant is proposed as control.
- **EX-011:** For a test the application assigns itself and reports with `setExperiment` (UX Analytics AN-224), the author shall give the key, two to five variants, their expected weights and the unit. Inlet cannot know that the assignment is random, and the page says so once.
- **EX-012:** For a split, Inlet knows the draw: the salt, the weights and the unit's ID give each unit its variant (Remote Config B.3). A unit shall be assigned by its first event in the run that carries the key **with that variant**. An event that carries another one — a device still living on its last answer after a new draw, or the first moments after another person signed in — assigns nobody, and the unit waits for its own. For a test the application assigns, the first event with one of the run's variants decides. A new draw needs a new key, for a split as for an application's test: starting is refused with `experiment_key_reused` when an earlier version of the config gave this key another salt, other weights, variants, another order of them or another unit. Every device then waits alike for its new answer; under the old key, those whose variant had not changed would be enrolled sooner, and with unequal weights that favours one group. A unit keeps its variant whatever later events say: a person belongs to the group they were drawn into. Units later seen with another variant are counted, and when they pass 1% the page warns and says what usually causes it: a shared device, or an application that sets the experiment itself.
- **EX-013:** Installations shall be enrolled only when they are neither ephemeral, the test installation nor a server installation, and only by events that are not background events (UX Analytics AN-047). When the unit is the user ID, an event without one enrols nobody, a user ID is one unit whatever its installations, and events of an ephemeral installation count, since the person is known.
- **EX-014:** A unit already assigned before the run began, in an earlier run of the experiment or because the split was published before it was measured, shall be enrolled like another from its first event in the run, and the page shall show the share of such units: they have already lived with their variant. When it passes a tenth, the start dialog recommends Reshuffle (Remote Config RC-027) with a new key (EX-012), which draws everyone anew.
- **EX-015:** With an activation event, only units that perform it in the run at or after their assignment are enrolled, at its first occurrence. The editor shall say that it must happen as often in every variant — opening the paywall, not pressing the button only one variant has —, and the balance check of EX-040 is made on the enrolled units, which is what reveals a bad choice. An application on Remote Config needs none when the change is visible at launch.
- **EX-016:** Population filters shall be those of UX Analytics AN-062 on platform, versions and country, and, for installations, install attribution and **new installations only**, those installed during the run, tested on the event that enrols the unit. The team's own devices are left out where they are drawn, by a population rule on the split (Remote Config RC-022); a condition above the split gives a tester the variant they want. A filter on anything the variant could change is not offered. There is none on locale, which UX Analytics does not filter on either: a split can target a locale in Remote Config.
- **EX-017:** The enrolments of a run — unit, variant, time — shall be recorded in the event store as they are found, by an hourly pass, and kept apart from the events, so that a long run on a database whose storage window is short does not enrol the same unit twice. An event that arrives late may move an enrolment earlier until the unit is counted, and changes nothing afterwards. Each enrolment records whether it was counted, and a unit is counted by the first pass after it has matured, whenever it was found, so that none is counted twice or forgotten. A unit erased and seen again is a new one, which is accepted.

### 6.3 Metrics
- **EX-020:** The kinds of metric shall be:

| Kind | A unit's value | Example |
| --- | --- | --- |
| Did it | 1 when the unit performed an event, with filters, in the window; else 0 | Subscribed |
| Finished a funnel | 1 when it completed a saved closed funnel of the same unit, entering and finishing in the window; else 0 | Onboarding completed |
| Came back | 1 when it performed an event, `app_started` by default, from the beginning of one day to the end of another, days being 24 hours counted from the enrolment and the first being day 1; else 0. It starts at day 2 at the earliest, since day 1 holds the enrolment itself. The window is of two days or more | Active on days 5 to 7 |
| How many | The number of times it performed an event in the window | Projects created |
| How much | The sum of a number param of an event in the window, with an optional cap per unit | Revenue |
| Crash-free | 0 when one of its sessions crashed in the window (EX-023); else 1 | Stability |

- **EX-021:** Every metric shall be measured on every matured unit, those who did nothing included as zero, from its enrolment to the end of its window, events at the same instant included and ordered by their ID. The enrolling event is left out of Did it, How many and How much when it is the activation event, and may be the first step of a funnel. The editor refuses a funnel that begins with `app_installed`, which nearly always comes before the variant. Background events count when they name the unit (UX Analytics AN-047), so that a purchase reported by a backend is seen.
- **EX-022:** The window shall be from 1 hour to 28 days, 7 days by default. It is the same for every metric of a run, except Came back, whose days lie inside it. Starting is refused with `experiment_window_too_long` when the window and its two days exceed what the storage settings surely keep at the measured volume (UX Analytics AN-164). When retention drops a week that waiting units need, those units are left out, counted, and shown as an interruption.
- **EX-023:** Crash-free shall be a guardrail of every new experiment where the database has received `app_started` with `crashReporting` true (UX Analytics AN-150), which the author may take out. It measures the units whose enrolling event belongs to a session with `crashReporting` true, which is known before the variant can do anything. A unit is not crash-free when a `session_crashed` names one of its sessions and its `crashedAt` lies in the window, whenever the event itself was sent, provided that it arrived before the unit was counted; for the kinds `native` and `unclean-exit`, `crashedAt` is when the run that died was last seen, up to a minute before, so that such a crash of the very session that enrolled the unit counts as after its enrolment, whatever its time; it is thus read by session, and for a user ID in the sessions where one of its events was seen, since a crash is often sent before the person has signed in again. A person who never opens the application again reports no crash, which the page says: the balance check and Came back are what show them.
- **EX-024:** A sum is pulled by a few very large values. The editor shall propose, for How much, a cap at the 99th percentile of the sums, over one window, of the units that had one above zero in the last 28 days, rounded; the page shows how many units it touched, and the value without the cap beside it.
- **EX-025:** A run shall read the definitions it froze at its start: editing or deleting a saved funnel changes nothing in it. When an event it reads is deleted or blocked, the metric ends and keeps its last result, marked; when that event serves the primary metric or the activation, the run ends, counting as EX-041 says, and, when the event was deleted with its data, only the units already counted. The dialogs that delete or block an event name name the experiments that still read it, those that run and those that ended and still follow somebody (UX Analytics AN-056, AN-059).

### 6.4 Planning
- **EX-030:** Before the start, the page shall estimate from the last 28 days of events: how many units would be enrolled each day of the run, from the curve by which distinct units came back in those days, since most of the people of a product appear in the first week and fewer new ones afterwards; the primary metric's present value, and its spread for a mean; and from them the planned size and the date at which each variant reaches it (Appendix B.5). It measures the 28 days that end one window ago, since the units of the last days cannot be followed for a whole window yet. Where more than 50,000 units would be enrolled, it measures 50,000 of them, drawn at random. The value of a split that is live is taken from its own units once 100 of them have been followed, and from everybody the filters let through below that; the answer says which. It recomputes as the author changes the smallest difference, the window or the weights, and shows three choices side by side: what a tenth, a fifth and two fifths would take. There is no plan where none can exist: a share of 0% or 100%, or one that the change asked for would take there; a mean without spread; a size past any number. The page says why, and the interval is then tuned to 5,000 units (B.3).
- **EX-031:** When the estimate passes 90 days, the page shall say that the experiment cannot answer the question asked and what could: a larger difference, a metric that more people reach, fewer variants, or a wider population. It does not refuse.
- **EX-032:** Without past data — a new event, an activation event nobody performed — the author gives the two figures by hand, and the page marks the plan as a guess. The present value of a share is below 1. An event never received may thus be named by an experiment: a start, and a secondary metric added to a run, give it its place in the catalog, under the limit of event names (UX Analytics AN-021), and are refused where the catalog is full.
- **EX-033:** Past its planned size without a verdict, and while units are still enrolled, the page says so and what to expect: "The planned number is reached and nothing shows. If there is no difference, half as many people again will usually say it." The planned size of the start shall be fixed with the run, since the method is tuned to it (Appendix B.3). The longest duration is 90 days at most, and by default the smaller of 90 days and one and a half times the estimate. A run that reaches it is ended by Inlet, which announces it.

### 6.5 Trust
- **EX-040:** The balance check shall compare, once a day, the enrolled units of each variant with the weights of the run by a chi-squared test. Below 0.001, which a sound run of 60 days meets about once in a hundred, the verdict is replaced by "Do not read this result", with the numbers received and expected, and the causes to look for, Inlet checking for itself those it can: a crash-free share that differs between variants, a variant absent from one platform or version, an activation event that only one variant has, a change of weights, `setExperiment` called late. The figures stay readable below, folded.
- **EX-041:** The run shall watch its source. A publication in the config database that changes the split's variants, their order, weights, unit, salt or key, or removes it, ends the run at that instant, with an activity that names the version, because units after it were not drawn as those before. So do unpublishing the config and deleting its database, which take the variants away from everyone. A run ended so counts only the units whose window had closed by then: the others lived part of it otherwise, and are shown as left out. The same holds for the units still waiting after a run was ended by hand, when such a publication, a shipped variant included, comes before their window closes; the ship dialog says how many. A publication that changes the split's population, or what a variant gives — a value of its own, the default, or a condition above or below the split that control falls through to — does not end it; it is marked on the chart, and the page advises a new run when a variant's value changed. Before publishing any of these, the publish review of the config database says which experiment it touches (Remote Config RC-130). Who publishes and may not read that experiment is told that one would end or change, without its name.
- **EX-042:** A day or more without the event store, or whose events were refused, shall be shown as an interruption on the chart and in the verdict. Units mature two days after it ends when it touches their window or the two days that follow it, so that what the SDKs kept can arrive, and a run is not finished before two days after the end of one that touches it or the two days after its own end.
- **EX-043:** A verdict before seven full days of enrolment shall carry the words "less than a week of people", because weekdays and weekends differ.
- **EX-044:** Units shall be counted only where analytics is enabled, and the page says so: "People who refused analytics received a variant and are not counted. It is normally the same in every variant." The editor warns when a parameter the split values is live, because it applies before the variant is recorded (Remote Config RC-129).

### 6.6 Results and Verdict
- **EX-050:** The results shall show, for each metric and variant: the matured units, the value, and, against control, the difference, absolute and relative, with its interval. Beside them: units enrolled and not yet matured, the planned size and the progress towards it, and the time of the last computation.
- **EX-051:** The interval shall be the sequential 95% interval of Appendix B.3, for every metric, always. It is true at every look, so that opening the page, or an agent asking every hour, costs nothing. The page explains it in one line — "This range holds however often you look" — and names the method in the documentation.
- **EX-052:** With more than one variant beside control, the primary metric and the guardrails shall be judged with the 5% divided by the number of variants beside control, so that five variants are not five chances to be wrong.
- **EX-053:** The verdict shall follow from the primary metric and the guardrails by Appendix B.6, and be one of these, for each variant and in words, but below the minimums of EX-055, where there is no verdict:

| Verdict | When |
| --- | --- |
| Better | The interval is wholly on the wished side of zero |
| Worse | The interval is wholly on the other side |
| No difference that matters | The interval holds zero and lies wholly within the smallest difference that matters |
| Too early to tell | Anything else, while the run can still mature units |
| Could not tell | Anything else, once it cannot |

Any verdict with a harmed guardrail says so in the same sentence: "Better, and it harms crash-free use", "Too early to tell, but it harms crash-free use".
- **EX-054:** A guardrail shall be **harmed** when its interval is wholly on the wrong side of zero, and otherwise "no harm seen", never "safe". A harmed guardrail is announced (EX-070).
- **EX-055:** Below 100 matured units in a variant, or for a share below 10 units that did and 10 that did not in the two groups together, no interval and no verdict shall be given, only counts. The sentence then says "No verdict yet." with how many have been followed, or, once everybody has been, "No verdict." and that there is too little to compare.
- **EX-056:** Secondary metrics shall show their intervals and no verdict, under the heading "To understand, not to decide". With ten metrics, one will move by chance, and the page says it there.
- **EX-057:** The chart shall show, by day, the difference on the primary metric with its interval as it was known that day, the versions and publications that happened, and the day the planned size was reached. A second view shows the value of each variant by day of enrolment.
- **EX-058:** A result may be read by platform, app version, country, or new against returning installations, as shares and means without interval or verdict, with the words "Differences between groups are often chance."
- **EX-059:** From a variant, a Viewer or above shall be able to open the funnel and the trend of UX Analytics split by the experiment, whose figures differ, since they count everyone in a range rather than matured units; both pages say so (UX Analytics AN-087).

### 6.7 Deciding
- **EX-060:** A Creator or Admin, or a key, shall be able to decide an experiment: ship a variant, keep control, or no conclusion, with a reason of at most 1,000 characters. It names the run that was read, as an end does, and is refused when another has been started since. The decision keeps the verdict, the figures and the interval of that moment. Deciding against the verdict, or before one, is allowed and marked: "Decided while it was too early to tell".
- **EX-061:** Shipping a variant of a split shall offer to put, in the draft of the config database, the split with that variant at 100%, for a person who may edit that draft. It publishes nothing. The population stays, so that a feature tested on one platform is shipped on that platform; the page says that the split can be removed later by giving the value as a default.
- **EX-062:** The list shall mark an experiment decided for more than 30 days whose split is still in the active version and that no run under way reads, and a running split of a config database that no experiment measures, with a link to act on each.
- **EX-063:** The list of experiments, with their hypothesis, verdict, decision and reason, shall be searchable and exportable. It is what the team has learnt, and it has no retention.

### 6.8 Notifications, Keys, MCP and Data
- **EX-070:** The notification settings of the analytics database shall announce, each switchable: a verdict other than "too early to tell", once per run and not once it is decided; a balance check that fails; a guardrail harmed; a run ended by a publication or by its longest duration. The message names the database, the experiment's name and what to do — "Paywall copy has a verdict" —, and links to it. It carries neither the variant, the key, an event name nor a figure (UX Analytics AN-182). The kinds are `experiment_verdict`, `experiment_untrusted`, `experiment_guardrail` and `experiment_ended`, sourced from the experiment's activity (Foundations FD-006).
- **EX-071:** Every start, end, decision, run ended by a publication, and change shall be an activity, with its actor and its time.
- **EX-072:** A secret key, and therefore MCP, shall do everything on this page: nothing of it reaches the people measured, and a shipped variant is a draft until it is published under Remote Config's rules.
- **EX-073:** `get_experiment_results` shall answer first with the verdict as a sentence, then the reasons not to trust it, then the figures. Its description shall say: report the verdict; "too early to tell" is an answer; do not judge from the difference alone. The daily chart comes only when it is asked for. A funnel is named in backticks, without its own backticks or line breaks. No tool leads an agent to publish: that is done when the user asks, after the difference and its warnings (Remote Config RC-130).
- **EX-074:** Results shall be computed hourly for running experiments and on demand at most every five minutes, in the background, one statement at a time over the partitions that new events reached, each within the limits of a query and taking a slot of UX Analytics AN-205 only when more than one is free, so that no person waits for it. A key, whose queries have fewer slots, may wait for one statement. While the event store does not answer, the last result is shown with its time.
- **EX-075:** The figures behind a result — per run, variant, metric and day: units, sum, sum of squares — shall be kept in PostgreSQL as long as the experiment, so that a result outlives the events it came from. They name nobody.
- **EX-076:** Erasing an installation or a user ID (UX Analytics AN-183) shall delete its enrolments with its events, and leave results already computed unchanged. A matured unit is added to the figures once and for good, so that neither an erasure nor retention moves a past result.
- **EX-077:** A Viewer or above shall be able to export an experiment as JSON or CSV: definition, runs, daily figures, verdicts and decision. An export holds no unit.
- **EX-078:** A variant's number of units is shown however small, to readers of the analytics database, who can already list units (UX Analytics AN-088, AN-120). A reader who may not read the config database sees the key and the variants, not the split's rules or values.

## 7. API Contract Direction
Endpoint paths are proposals; the flows are requirements. All are under `/v1/analytics-databases/{id}`, with a secret key or a signed-in session.
- `GET` and `POST /experiments`; `GET`, `PATCH`, `DELETE /experiments/{experimentId}`
- `POST /experiments/plan` — a definition, saved or not; the estimate of EX-030
- `POST /experiments/{experimentId}/start`, `/end`, `/decide`; the last two with `run`, the number of the run that was read; `PATCH` archives and unarchives
- `GET /experiments/{experimentId}/results?run&by`; `POST …/results/refresh`
- `GET /experiments/{experimentId}/activity`; `GET /experiments/{experimentId}/export?format`
- `POST /experiments/{experimentId}/ship` — writes the config draft of EX-061; `/redraw` — writes a new salt and key there (EX-003, EX-014)
- `GET /v1/config-databases/{id}/experiments` — the experiments that read its splits, for the pages of Remote Config, with what unpublishing the config would do to them

### 7.1 Resource, Action and Credential Matrix — Experiment Rows
| Resource | Action | Publishable key | Secret server key / MCP | User role required |
| --- | --- | --- | --- | --- |
| Experiment, results, activity | Read, export | No | Yes | Viewer or above |
| Plan | Run | No | Yes | Viewer or above |
| Experiment | Create, edit, start, end, decide, archive | No | Yes | Creator or Admin |
| Experiment | Delete | No | Yes | Creator or Admin |
| Config draft, from a decision or for a new draw | Write | No | Yes | Creator or Admin of the config database too |

### 7.2 Error Codes
| Code | Status | When |
| --- | --- | --- |
| `experiment_not_found` | 404 | |
| `experiment_invalid` | 400 | A definition outside sections 6.1 to 6.3, with the path |
| `experiment_source_missing` | 409 | EX-010 |
| `experiment_key_in_use`, `experiment_key_reused` | 409 | EX-005, EX-012 |
| `experiment_state_conflict` | 409 | An action the state does not allow, a change of a fixed field during a run, or an end or a decision of a run that is not the latest |
| `experiment_limit_reached` | 409 | EX-003, EX-004 |
| `experiment_window_too_long` | 409 | EX-022 |
| `analytics_busy`, `analytics_unavailable`, `query_limit_exceeded` | 503 | As UX Analytics 7.4 |
| `confirmation_mismatch` | 400 | Foundations FD-022 |

## 8. Interfaces
### 8.1 Management Interface
Experiments is a panel of **Insights** in the analytics database, after Cohorts.
- **The list:** running first, each with its name, the days it has run, its progress as a bar with its number, and its verdict in words; then those to clean up; then decided, with what was learnt.
- **An experiment:** the verdict is the largest text of the page, a sentence. Under it, what qualifies it. Then the primary metric with its chart, the guardrails, the secondary metrics folded, and the definition at the side. Better and worse are said in words, never by green and red alone.
- **The editor:** a page in five questions: What are you testing? Who counts, and from when? What should get better, and by how much would it matter? What must not get worse? How long will it take? The plan answers beside it as the author writes.
- **In Remote Config:** a split shows Measure this split, or the experiment's verdict and a link; the publish review carries the warnings of EX-041.
- **An empty panel** explains in three sentences what an experiment is, and lists the splits that nobody measures.

### 8.2 MCP Tools
**Reading:** `list_experiments`, `get_experiment`, `get_experiment_results`, `plan_experiment`, `list_experiment_activity`, `list_config_experiments` (those that read a config database), `export_experiment`.
**Writing:** `create_experiment`, `update_experiment` (archives too), `start_experiment`, `end_experiment`, `decide_experiment`, `ship_experiment_variant` and `redraw_experiment` (to the config draft), `refresh_experiment_results`.
**Destructive:** `delete_experiment`, echoing the exact name.

## 9. Data Contracts
### 9.1 Definition
```json
{
  "name": "Paywall copy",
  "hypothesis": "Putting the annual plan first brings more subscriptions.",
  "source": { "kind": "split", "configDatabase": "cfg_…", "condition": "cnd_9r3v8w2n6h5j" },
  "control": "control",
  "unit": "installation",
  "activation": { "event": "paywall_viewed" },
  "window": { "value": 7, "unit": "day" },
  "filters": [],
  "primary": { "kind": "did", "event": "subscription_started", "filters": [], "direction": "up", "smallest": 0.4 },
  "secondary": [ { "kind": "sum", "event": "purchase_completed", "param": "amount", "cap": 200, "direction": "up" } ],
  "guardrails": [ { "kind": "crashFree", "direction": "up" } ],
  "longestDays": 60
}
```
An application-made source is `{"kind": "app", "key": "checkout", "variants": [{"key": "a", "weight": 5000}, {"key": "b", "weight": 5000}]}`. The kinds of metric are `did`, `funnel` (with `funnelId`), `returned` (with `event`, `fromDay` and `toDay`), `count`, `sum` and `crashFree`. `smallest` is relative to control.

### 9.2 Results
For the run: state, the key, the control and the definition it froze at its start, enrolled, matured and planned units per variant, units seen in two variants, the balance check with its probability, the interruptions, and `computedAt`. For each variant but control: `verdict`, `sentence`, `cautions`. For each metric and variant: units, value, difference, relative difference, low and high bounds of each, the confidence used, and for a sum the units capped.

### 9.3 Data Model
**PostgreSQL**
- **Experiment:** ID (`aex_`), analytics database, name, definition (`jsonb`), state, archived, created by, timestamps.
- **Experiment Run:** ID, experiment, number, frozen definition with variants, weights and salt, config version, planned size, confidence, started and ended at, reason of its end, matured up to, its decision, decided by, at and reason, and the figures and ranges at the decision (`jsonb`).
- **Experiment Figure:** run, variant, metric, day, and, once for the whole and once per platform, for the first fifty app versions and countries seen in the run, the others together, of which the page shows the ten largest, for new and returning units, and for each day of enrolment (EX-057): units, sum, sum of squares, the sum without the cap, capped units. Added to, never recomputed.
- **Experiment Day:** run, variant, day, units enrolled, waiting, left out, and seen with another variant; the probability of the balance check that day. **Experiment Interruption:** run, from, to, reason.
- **Experiment Activity.**

**Event store**
- **Experiment Enrolment:** database key, run, unit, variant, assigned at, enrolled at, whether counted, another variant seen. A derived record like the installation's, outside the weekly partitions, erased with its unit under UX Analytics AN-184, and deleted 30 days after the run finished, which is up to two days after its last unit was counted, or with the experiment: from then on a run names nobody.

### 9.4 Scale and Budgets
At the reference workload of UX Analytics 9.5, with 20 running experiments of 100,000 enrolled units each and seven metrics:

| Operation | Budget at the 95th percentile |
| --- | --- |
| Hourly pass, all experiments | 5 minutes in all, in statements of 30 seconds at most |
| Results page | 300 ms, from PostgreSQL |
| Plan | 10 s |
| Ingest | Unchanged |

## 10. Key Business Rules
- A unit belongs to the variant its draw gave it, from the first event that shows it received it.
- Every unit is followed for the same time, and counts when that time has passed.
- What decides is chosen before the start.
- An interval is true at every look.
- A result that fails the balance check has no verdict.
- "Too early to tell" is a result.
- Inlet ends a run whose draw has changed, and decides nothing.
- Nothing here changes what anybody receives. A variant is shipped by publishing a config.

## 11. Non-Functional Requirements
- **Correctness:** the arithmetic is one module of `packages/shared`, with fixed examples checked against an independent implementation, and the simulation of Appendix B.4 in the test suite.
- **Privacy:** no new data is collected or sent. Enrolments are derived from events that people's consent already covers.
- **Accessibility:** as Foundations 12.5. The verdict and every interval exist as text; the chart has a table.
- **Language:** the words of a verdict are fixed and reviewed, since they are the product. No "significant", "confident" or "winner".

## 12. Acceptance Criteria
**Verdicts**
- Over 2,000 simulated experiments without a difference, looked at 60 times each, at most 5% ever say Better or Worse, for a share of 1%, of 5%, of 30% and of 99%, and for a skewed sum, each with weights of 50/50, 80/20, 90/10 and 95/5.
- Over 2,000 with a true difference equal to the smallest that matters, at least 78% say Better by the planned size.
- With five variants and no difference, at most 5% name any of them.
- A run whose interval holds zero and lies within the smallest difference says so, and does not say Too early.
- Below 100 matured units, no interval is returned by the page, the API or the tools.

**Enrolment**
- A unit of an application-made test seen with A, then with B, counts in A, and in the share of units seen in both.
- After Reshuffle and a new key at 90/10, with returning devices and no difference, the balance check passes and neither Better nor Worse is given; a device that still sends the old key is not enrolled, and no unit is ever in a group its draw did not give. Starting again under the old key is refused.
- With an activation event, a unit that never performs it is not counted, and one that converted before it is counted as not converted unless it converts again.
- A purchase sent by a backend with the user ID counts for a run whose unit is the user ID.
- A unit enrolled six days ago with a window of seven is in no figure, and is shown as waiting.
- On a database that keeps 20 days of events, a run of 40 days enrols nobody twice.

**Trust**
- With 4,890 and 4,120 units for equal weights, no verdict is given, on the page or by the tool. With 5,020 and 4,980 there is one.
- Publishing 60/40 over 50/50, removing the split, unpublishing and deleting the config database each end the run, say so, and leave out the units still in their window. The publish review, the validation route and the tool had warned.
- An activation event that only one variant has fails the balance check.
- A crash sent at the next launch, before the person has signed in, counts against the variant they had, at the time it happened.
- A funnel whose first step is the activation event measures people, and one that begins with `app_installed` is refused.
- With ClickHouse stopped, the last result is shown with its time. Three days without it count nobody as having done nothing.

**Keeping**
- The primary metric cannot be changed during a run, by any route or tool.
- Thirty days after a run finished, no table names a unit of it.
- After erasing a unit, its enrolment is gone and the figures are the same.
- After retention has dropped the run's first weeks, its results are the same.
- Shipping a variant leaves the active version unchanged and the draft with that variant at 100%.
- A Slack message about an experiment holds no variant, no event name and no figure.

**Use**
- A split that has been live for a week, in an application on `inlet-sdk` with both modules, is measured without a new version of the application.
- The answer of `get_experiment_results` begins with the sentence the page shows.

## 13. Risks and Mitigations
- **Too few people.** Most small products cannot see a 5% change. Mitigation: the plan says it before the start, in days; "Could not tell" is an accepted end.
- **The method costs people.** An interval that is true at every look needs about 1.7 times as many units as one looked at once. Mitigation: the plan includes it; the alternative is a rule nobody keeps.
- **A variant that reports less.** Mitigation: the balance check, with the crash-free share beside it.
- **Old units.** People who had the variant before the measure may behave otherwise. Mitigation: EX-014.
- **Many experiments, many chances.** Twenty experiments without effect may produce one false verdict. Mitigation: the interval is stricter than 5% in practice (Appendix B.4); the page of what was learnt invites a second run.
- **Interactions between experiments.** Mitigation: each is randomised by its own salt, so that the others weigh equally on its variants; the documentation says when that is not enough.
- **Consent differs between variants.** If a variant changes who enables analytics, the groups differ. Mitigation: the balance check; the editor warns when a split's parameters serve the consent screen, if the author says so.

## 14. Decisions
**Confirmed with the product owner**
- Experiment results complete what Remote Config and UX Analytics already have, and are to blend into them.

**Decided in this PRD, from the research, the simulation and the audit**
- *A part of UX Analytics, not a database type.* It stores nothing an application sends, and its first question is always asked of events.
- *One method, true at every look.* Teams look every day, and agents every hour. An ordinary 95% interval looked at 60 times is wrong about a third of the time.
- *Frequentist rather than Bayesian.* "Between 5% and 85% more" can be checked by anyone against a simulation; "94% chance to win" is read as certainty and depends on an assumption nobody sees.
- *The variant of the draw, then kept.* Vendors keep the first variant they see; Inlet computes the draw, so it can tell a new variant from the memory of an old one. Leaving out the units that changed would remove people unevenly.
- *Only matured units.* Counting everyone from their first day favours whichever variant converts sooner.
- *An activation event rather than an automatic exposure.* Applications read their parameters at launch, so a read says nothing about what was seen; and an event the team already tracks costs no SDK.
- *A failed balance check hides the verdict,* where most tools show a warning beside it.
- *Two standard errors and the larger taken.* The usual one is wrong for a small group with rare conversions, which is what a cautious 90/10 split of a paywall is.
- *The 0.001 threshold,* as GrowthBook uses, since the check is itself looked at every day.
- *No adjustable confidence.* It would be adjusted when the answer is unwelcome.
- *A change of weights ends the run,* although it moves few units (Remote Config, Appendix B.3), because it moves them in one direction.

**Recommended defaults, adjustable in technical design**
- Window 7 days. Smallest difference proposed: a fifth. Longest duration 90 days. Minimum 100 units, 10 and 10. Limits of EX-001 and EX-004.

**Design notes for later releases**
- *Variance reduction from behaviour before the enrolment* (CUPED), which can save a third of the people for returning users.
- *An in-app message with an edition per variant* of a split, and a message's holdout read as an experiment.
- *Mutually exclusive splits* in Remote Config, once a team runs many at once.
- *Guarded rollouts:* a percentage that steps up while no guardrail is harmed, with the same intervals.
- *Email's tests and holdouts* read with the method of B.3 when they are shown while they run: their fixed intervals (Email Campaigns and Flows A.3) are right for one look at a time chosen before.

## 15. Release Plan
**Release 15 — Experiments.** Experiments and runs, enrolment, the six kinds of metric, planning, the balance check, sequential intervals, verdicts, guardrails, decisions, shipping to a config draft, notifications, export, erasure and MCP. *A team can end an argument.*

It needs Releases 8 and 9, which have shipped, and nothing of Releases 11 to 14. It needs no change to `inlet-sdk`.

## Appendix A — Landscape
Research performed December 24, 2026, from the vendors' documentation.

| Tool | Hosting | Who counts | Method | Looking early | Balance check | Why not for Inlet's users |
| --- | --- | --- | --- | --- | --- | --- |
| Firebase A/B Testing | SaaS | Everyone targeted, or those who trigger an activation event | Frequentist, 5%, refreshed daily; Bayesian until October 2023 | No correction described | Not described | SaaS; tied to Google Analytics |
| PostHog | SaaS; self-hosting discouraged | Units with an exposure event; first variant kept, or units seen in several left out | Bayesian or frequentist; at least 50 exposures, and 5 conversions for a funnel | Sequential option in the frequentist engine | Automatic from 100 exposures | A heavy stack; the choice of engine is the team's |
| GrowthBook | Self-hosted, SaaS | Exposures from the team's warehouse; warns on units exposed to several variants | Bayesian by default, or frequentist; variance reduction | Sequential intervals as an option of the frequentist engine | Warning below 0.001 | Needs a data warehouse and its queries |
| Statsig | SaaS | Exposures logged by its SDK | Frequentist or Bayesian, sequential option, variance reduction | Mixture sequential test | Yes | SaaS; depth for data teams |
| Optimizely | SaaS | Visitors bucketed | Sequential by design | Yes | Yes | Priced for enterprises |
| Eppo, LaunchDarkly | SaaS | Assignments or flag evaluations | Several | Options | Yes | Priced for enterprises |

What the research changed: an activation event, as Firebase offers, instead of an automatic exposure; the unit kept in one variant; the balance check and its threshold; guardrails kept out of the correction for many variants of the secondary metrics, and judged themselves; sequential intervals of the kind GrowthBook implements after Waudby-Smith and others, but on by default and without a switch; and a plan in days before the start.

**Considered and refused:** a probability of winning; a choice of engine; results by segment with verdicts; stopping by itself; a minimum of two weeks imposed on everyone, replaced by EX-043.

## Appendix B — Exact Semantics
### B.1 Enrolment
For a run that started at `s` and ended enrolment at `e`, over the events of the database that are neither background events nor those of a server or test installation, nor, when the unit is the installation, of an ephemeral one:
1. The assignment of a unit is its earliest event, by effective time then event ID, in `[s, e)` whose experiment map has the key with, for a split, the variant the run's salt and weights give the unit (Remote Config B.3), and, for a test the application assigns, any variant of the run.
2. Without an activation event, the enrolment is the assignment. With one, it is the unit's earliest matching event in `[s, e)` at or after its assignment.
3. The unit is kept if the enrolling event passes the filters.
4. It matures at its enrolment plus the window plus two days, which let late events arrive. It is then measured on the events from its enrolling event to the enrolment plus the window, as EX-021 says, and added to the figures of the day it matured. A crash that ended the enrolling session counts from its enrolling event on, though its time may say it came before (EX-023).

### B.2 Difference
For control with `n₀` matured units, mean `m₀` and variance `v₀`, and a variant with `n₁`, `m₁`, `v₁`, the difference is `d = m₁ − m₀`, and `s` the larger of two standard errors: `√(v₀/n₀ + v₁/n₁)`, and `√(v (1/n₀ + 1/n₁))` where `v` is the variance of the two groups taken together. A share is a mean of zeros and ones. The second guards against a small group that has seen almost no conversion, whose own variance is then close to zero and its interval falsely narrow; with equal groups the two are nearly the same.

The relative difference is `d / m₀`. Its standard error is `√(v₁/n₁ + (m₁/m₀)² v₀/n₀) / m₀`, which counts the uncertainty of control as well, and its interval uses the same factor (B.3). It is shown when the absolute interval excludes zero and `m₀` is more than five of its own standard errors. The verdict always comes from the absolute one; near zero the two may differ slightly.

### B.3 Interval
With `N = n₀ + n₁`, `a` the 5% divided by the number of variants beside control for the primary metric and the guardrails, and 5% for a secondary metric, and `P` the planned size of the two groups together (B.5), or 5,000 when there is no plan (EX-030):

`r = (−2 ln a + ln(1 − 2 ln a)) / P`

`half-width = s × √( 2 (N r + 1) / (N r) × ln( √(N r + 1) / a ) )`

The interval is `d ±` the half-width. It is the asymptotic confidence sequence of Waudby-Smith and others, in the form GrowthBook documents. `P` is fixed for the run: it says where the interval is tightest, and the promise holds whatever it is. At `N = P` and `a = 0.05` the factor in front of `s` is 3.04, where an interval looked at once has 1.96.

### B.4 What Was Simulated
Four thousand experiments without a difference for each line, looked at 60 times at even steps, with the minimums of EX-055, and two equal groups.

| Share | Units in all | Ordinary interval, ever wrong | Ordinary, wrong at the end only | This interval, ever wrong |
| --- | --- | --- | --- | --- |
| 1% | 20,000 | 28% | 4.4% | 1.5% |
| 5% | 20,000 | 34% | 4.5% | 1.1% |
| 30% | 20,000 | 33% | 4.9% | 1.5% |
| 5% | 200,000 | 32% | 5.1% | 1.4% |

With unequal groups the second standard error of B.2 is what keeps the promise. Six thousand experiments a line, 20,000 units:

| Share | Weights | With the first error alone | As specified |
| --- | --- | --- | --- |
| 1% | 80/20 | 4.3% | 0.4% |
| 1% | 90/10 | 18.6% | 0.2% |
| 1% | 95/5 | 37.5% | 0.0% |
| 5% | 90/10 | 3.5% | 0.6% |
| 99%, such as crash-free | 90/10 | 17.9% | 0.3% |

For a skewed sum, where a twentieth of the units have a log-normal value, it was wrong in 1% of experiments with equal groups and 0.1% at 90/10, against 9% with the first error alone. With a true difference, 1.7 times the units of an ordinary test gave a verdict in 80% of experiments, for shares of 5% and 30% and weights of 50/50, 80/20 and 90/10. Without one, "No difference that matters" was reached by the planned size in about 60 to 75% of experiments in equal groups, and by one and a half times it in 90 to 95%.

### B.5 Plan
For a share `p` and a relative difference `x`, with `q = p (1 + x)`, and `w₀` and `w₁` the shares that control and the variant are of the two together, the two need in all

`P = 1.7 × (1.96 + 0.84)² × (p (1 − p) / w₀ + q (1 − q) / w₁) / (q − p)²`

units, each its share of them. For a mean, both variances are the one measured. With `k` variants beside control, 1.96 becomes the normal quantile for the 5% divided by `k`, the 1.7, then a little generous, is kept, and the largest pair decides. The date is reached when the units enrolled, by the estimate of EX-030, have that number, plus the window and the two days of B.1. For 5% in two equal groups and a fifth more, 13,900 each; for two fifths, 3,800 each, rounded to the hundred above. EX-030 says when there is no plan.

### B.6 Verdict
For each variant, in this order: no verdict when the balance check fails, or below the minimums. With `L` and `H` the bounds of the difference in the wished direction, and `S` the smallest difference that matters, `x × m₀`: *Better* when `L > 0`; *Worse* when `H < 0`; *No difference that matters* when `−S < L` and `H < S`; else *Too early to tell* while units are enrolled or maturing, and *Could not tell* afterwards. A run may say Better before its planned size. A verdict of Better or Worse, once given, is kept in the activity, and may be followed by another as units arrive; the page says "It said Better on January 9." A guardrail is harmed when `H < 0` in its own wished direction; it changes no verdict and is added to its sentence (EX-053).

## Appendix C — Extension Points in the Current Code
For the technical specification; paths as of commit `87c2e79`.
- IDs: `packages/shared/src/ids.ts` gains `analyticsExperiment: 'aex'`.
- Statistics: a module of `packages/shared` with B.2 to B.6 as pure functions, used by the API, the interface's plan and the tests; In-App Messages uses it too, and Email Campaigns A.3 lives beside it.
- Event store: one table in `apps/api/clickhouse/`, with the lightweight deletes of the erasure worker.
- Queries: the filters, funnels and slots of the analytics services.
- Config: the change summary a publish already computes (Remote Config RC-052) says whether a measured split changed.
- Interface: the Insights panel of the analytics pages, and the split editor of the config pages.
