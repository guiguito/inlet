# Release 15 (Experiments): acceptance matrix

**Task 6, Step 2, January 2, 2027.** Every criterion of section 12 of [`docs/prd/experiments.md`](../prd/experiments.md), split where a bullet makes several claims, with the test that proves it. The body of each test was read for the claim itself. **[A]** marks a test written for this audit: what no other proved.

Short names: `counting.test` is `apps/api/test/integration/experiments-counting.test.ts`, and so on for each file there that begins with `experiments-`; `experiments.test` is that file itself; `mcp.test` is beside them; `unit/` is `apps/api/test/unit/`, `ui/` is `e2e/ui/`, `api/` is `e2e/api/`. Test names are exact, or cut with "…".

All 29 rows pass. None was weakened.

## Verdicts

| Criterion | Evidence |
| --- | --- |
| Without a difference, 60 looks, at most 5% ever say Better or Worse, for 1%, 5%, 30%, 99% and a skewed sum, at four weights | `unit/experiment-simulation` "at %i to %i, at most one in twenty ever says Better or Worse" (20 cases of 2,000), and "the same look at an ordinary interval would be wrong far more often…" |
| With the smallest difference that matters, at least 78% say Better by the planned size | `unit/experiment-simulation` "of %d, and %d of it more…" (four cases) |
| With five variants and no difference, at most 5% name any | `unit/experiment-simulation` "with five variants, at most one in twenty names any" |
| A range that holds zero within the smallest difference says so, and not Too early | **[A]** `acceptance.test` "says No difference that matters, and not Too early…" (API and tool); `unit/experiment-words` "then the range, in the direction wished for" |
| Below 100 matured units no interval: page, API, tools | `results.test` "gives counts alone below the minimums, on every route"; `ui/experiments` "an event that a running experiment reads says so…"; the tool hands on the answer of that route (`mcp.test` "has an agent call each of them…") |

## Enrolment

| Criterion | Evidence |
| --- | --- |
| Seen with A, then B: counts in A, and in the share of both | `enrolment.test` "keeps the first variant of a test the application assigns, and counts who is seen in both"; `results.test` "answers the sentence first…" (the share, in words) |
| A new key at 90/10, returning devices, no difference: balanced, neither Better nor Worse, nobody by the old key, nobody outside their draw | **[A]** `acceptance.test` "after a redraw at 90/10…" (4,000 devices, one in ten with the old key for good, one in ten for a moment with another's variant) |
| Starting again under the old key is refused | The same test; `source.test` "refuses a key that an earlier version drew otherwise…" |
| Never performs the activation: not counted. Converted before it: not converted, unless again | **[A]** `acceptance.test` "with an activation: …"; `counting.test` "measures the six kinds…" |
| A purchase sent by a backend counts for a run of user IDs | `counting.test` "counts what enrolled a unit when no activation does, and a purchase sent by a backend with the user ID alone" |
| Enrolled six days ago with a window of seven: in no figure, shown as waiting | `counting.test` "counts a unit with a window of seven days on day nine and not before…" |
| A run of 40 days on 20 days of events enrols nobody twice | `enrolment.test` "enrols nobody twice over 40 days where storage keeps 20" |

## Trust

| Criterion | Evidence |
| --- | --- |
| 4,890 and 4,120: no verdict, page and tool. 5,020 and 4,980: one | **[A]** `acceptance.test` "journey 5.3…" (real events and passes, API and tool); `results.test` "puts "Do not read this result"…"; `ui/experiments` "data that cannot be trusted…" |
| 60/40, the split removed, unpublished, the config database deleted: each ends the run, says so, leaves out who was in their window | **[A]** `acceptance.test` "%s: warned of, ends the run, says so, and leaves out…" (the four); `source.test` "ends the run at the instant of %s…" (nine acts) |
| The review, the validation route and the tool had warned | The same four, each with the tool; `source.test` "warns of each before…"; `ui/experiments` "a result: …" (the publish review), `ui/experiments-review` "unpublishing or deleting a config database, and rolling it back, name the experiments they end" |
| An activation that one variant alone has fails the balance | **[A]** `acceptance.test` "with an activation: …" (from events, with the cause named) |
| A crash sent at the next launch, before sign-in, counts at its time and against its variant | `counting.test` "reads a crash by its session and at its own time…" |
| A funnel whose first step is the activation measures people | `counting.test` "measures the six kinds…" (unit 6, entered by the event that enrols) |
| A funnel that begins with `app_installed` is refused | `experiments.test` "refuses, by path, what sections 6.1 to 6.3 do not allow" |
| ClickHouse stopped: the last result with its time | **[A]** `acceptance.test` "shows the last result with its time while the event store is away" (the event store of the server refuses; the process itself was not stopped) |
| Three days without it count nobody as having done nothing | `counting.test` "counts nobody as having done nothing after three days without the event store" |

## Keeping

| Criterion | Evidence |
| --- | --- |
| The primary metric cannot change during a run, by any route or tool | `experiments.test` "fixes what EX-003 names while a run goes on…"; **[A]** `acceptance.test` "journeys 5.1, 5.2, 5.4 and 5.5…" (`update_experiment`) |
| Thirty days after a run finished, no table names a unit of it | The same test (every table of PostgreSQL is searched); `counting.test` "forgets every unit 30 days after the last was counted…" |
| After an erasure the enrolment is gone and the figures are the same | `erasure.test` "takes the enrolments of an installation and of a user ID…" |
| After retention dropped the first weeks, the results are the same | **[A]** "journeys 5.1, 5.2, 5.4 and 5.5…" (the whole answer compared, but for the versions marked on the chart, which the event store gives) |
| Shipping leaves the active version, and the draft has the variant at 100% | `source.test` "ships a variant into the draft at 100%…"; the journeys, by the tool |
| A Slack message holds no variant, no event name, no figure | **[A]** `acceptance.test` "writes to Slack of a verdict, a guardrail, a failed balance and an end…" (the four kinds, as Slack received them) |

## Use

| Criterion | Evidence |
| --- | --- |
| A split live for a week, in an application on `inlet-sdk` with both modules, is measured without a new version of it | **[A]** `api/experiments-acceptance` "a split live for a week in an application on inlet-sdk 0.6.0…": the package of npm, installed outside the repository; 280 devices, launched 17 and 10 days ago by their clock; each counted once, in the variant it showed. What the package runs is the same as the build of this repository: only type declarations differ |
| The tool begins with the sentence of the page | `mcp.test` "has an agent call each of them…"; each `acceptance.test` that has a result |

## Journeys, by the API with a secret key and by the tools

| Journey | Evidence |
| --- | --- |
| 5.1, 5.2, 5.4, 5.5 | **[A]** `acceptance.test` "journeys 5.1, 5.2, 5.4 and 5.5…": planned at 13,900 and 53 days, then 3,800 and 21; 640 people a day; Too early on day 12, asked twice; Better; decided, shipped, published by a person; the split marked after 60 days, and gone once it is the default. In the browser: `ui/experiments` |
| 5.3 | **[A]** `acceptance.test` "journey 5.3…", to the new run |

## The version before, on the migrated databases

Step 3, tried by hand: `b2d9fa04` started on both stores migrated and filled by this version (a draft, three running, two ended that still followed people, one decided, one announcement not sent). It started, took events, showed the overview and a trend, published, erased a user and an installation, and deleted an analytics database. Back on this version: every figure the same, the interruption shown, the announcement lost, the switches of Slack kept, the enrolments of the erased still there until erased again as [DEPLOYMENT](../DEPLOYMENT.md#to-the-release-with-experiments) says, and those of the deleted database gone. Nothing was logged as an error by either.

## Seen, and left

- The plan rounds to the hundred above ("You need 3,800 in each variant") and the verdict does not ("950 of 3,752"). Journey 5.2 writes 3,800 in both.
- Two events of one millisecond are ordered by their ID (EX-021), which is random within it: a conversion tracked in the same millisecond as the activation may not count. No person is that fast; a test that tracks both at once is.
