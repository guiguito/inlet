# Product

<!-- impeccable:product-schema 1 -->

> Inferred from the repository (README, docs/prd/foundations.md §20, the source) under the
> owner's instruction to make all choices. Nothing here was confirmed in an interview.

## Platform

web

## Users

Developers and small product teams who run Inlet on their own server. They come in from a Slack
message or a hunch ("checkout looks off since 1.5.0") and move between four kinds of evidence:
what users said, what crashed, what the numbers did, and which config is live. Secondary:
non-developer teammates invited to one database, and respondents who only ever see a hosted form.

## Product Purpose

One self-hosted server and one SDK for an app's feedback, crash reports, analytics and remote
config, joined per user. Success is going from a symptom to its cause to a published, reversible
change without leaving Inlet.

## Positioning

One identity across four modules, on the operator's own server, operable by a coding agent over
MCP. Numbers are exact, never sampled; forms and configs are immutable numbered versions.

## Operating Context

Projects hold databases of four types: feedback, crash, analytics, config. Work happens on wide
desktop monitors beside an editor; triage links are also opened from Slack on a phone. Screens are
re-visited daily and data-heavy (tables, timelines, funnels, cohort grids, stack traces, JSON).

## Capabilities and Constraints

- React 19, Tailwind 4, Radix primitives, TanStack Query; served as static files by the API.
- Existing addresses (`?tab=`, `?panel=`) are bookmarked and linked from Slack: they must keep
  opening what they opened.
- Hosted forms (`/f/:slug`) and the reference renderer (`/render/:id`) are unbranded: they belong to
  the operator and take no Inlet identity.
- No third-party requests from the interface: fonts and assets are self-hosted.
- Terminology: project, feedback / crash / analytics / config database, response, group, release,
  installation, parameter, condition, version.

## Brand Commitments

- Name: Inlet; lowercase "inlet" only in the wordmark and code.
- Tagline: Hear it. Catch it. Count it. Change it.
- Voice: second person, present tense, plain words, no exclamation marks; errors say what to do.
- The owner asked for a new logo and a new look; the previous mark, zinc palette and orange accent
  are not commitments.

## Evidence on Hand

`docs/screenshots/` holds demo-data captures ("Tideline"). No customers, testimonials or usage
figures exist; do not invent any.

## Product Principles

1. The work comes first; configuration is grouped away from it.
2. Say what is counted, over which days, and what is missing.
3. Moving sideways between a project's databases costs one click.
4. Destructive actions name their impact before they run.
5. Every state has words, not only a colour.

## Accessibility & Inclusion

Visible keyboard focus everywhere (PRD 12.5), text alternatives for colour-coded state, light and
dark both designed. Target WCAG 2.2 AA.
