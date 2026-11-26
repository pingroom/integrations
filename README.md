# PingRoom Integrations

A small Cloudflare Worker that connects GitHub, GitLab, Vercel, Netlify, Railway,
CircleCI, Sentry and Linear to [PingRoom](https://pingroom.io).

Those services send webhooks with large payloads that PingRoom's incoming webhook
does not understand. This Worker sits in between. It receives the provider's
webhook, writes a short readable Ping (or a live progress card) from it, and
forwards that to your room's PingRoom incoming webhook. It stores nothing and
logs nothing.

```
GitHub, GitLab, ...  --POST-->  this Worker  --POST-->  https://api.pingroom.io/api/webhooks/{roomCode}/{secret}
```

The repository also holds a second, separate Worker for your own GitHub
notifications (mentions, review requests, assignments), which GitHub does not
send as webhooks. See [Your GitHub notifications](#your-github-notifications).

## The URL

Take your room's PingRoom incoming webhook URL:

```
https://api.pingroom.io/api/webhooks/ROOMCODE/SECRET
```

and give the provider this one instead:

```
https://<your-worker-host>/<provider>/ROOMCODE/SECRET
```

`<provider>` is one of `github`, `gitlab`, `vercel`, `netlify`, `railway`,
`circleci`, `sentry` or `linear`. `ROOMCODE` and `SECRET` are the same two values
as in your PingRoom webhook URL. They are passed straight through. The Worker
does not keep them.

`<your-worker-host>` is wherever this Worker is deployed. If you are using
someone else's deployment, they will tell you the host. To run your own, see
[Self-hosting](#self-hosting).

Check that it works without any provider:

```sh
curl -X POST "https://<your-worker-host>/github/ROOMCODE/SECRET" \
  -H "Content-Type: application/json" -H "X-GitHub-Event: issues" \
  -d '{"action":"opened","issue":{"number":1,"title":"Test issue","html_url":"https://github.com/o/r/issues/1","user":{"login":"me"}},"repository":{"full_name":"o/r"}}'
```

You should get PingRoom's JSON answer back and a Ping on your phone.

## What you get

Ordinary Pings, one per event, with a title of at most 40 characters and a
message of at most 120. Where the payload has a link to the pull request, run,
issue or deployment, the Ping carries it as a tappable button.

Live progress cards, for things that start, run and finish. The first event
starts a card on the lock screen, later events move it in place, and the last
event ends it with one alert. Each card is tied to the thing it tracks by a
correlation id such as `github:run:289782451`.

Failures are marked urgent so they break through Focus and Do Not Disturb:
failed deploys, failed pipelines and workflows, and critical metric alerts.
Nothing else is urgent.

### Supported events

| Provider | Path | Event | Result |
|---|---|---|---|
| GitHub | `github` | `pull_request` opened | Ping |
| | | `pull_request` closed and merged | Ping |
| | | `pull_request` ready_for_review | Ping |
| | | `pull_request` review_requested | Ping |
| | | `issues` opened, closed | Ping |
| | | `release` published | Ping |
| | | `workflow_run` requested, in_progress, completed | Live card keyed by run id. A failed, timed out or startup-failure run is urgent |
| | | `ping` | Answered 200, nothing sent |
| GitLab | `gitlab` | Pipeline Hook | Live card keyed by pipeline id. A failed pipeline is urgent |
| | | Merge Request Hook: open, merge | Ping |
| | | Deployment Hook: running, success, failed, canceled | Live card keyed by deployment id. A failed deployment is urgent |
| Vercel | `vercel` | `deployment.created`, `.succeeded`, `.error`, `.canceled` | Live card keyed by deployment id. An error is urgent |
| Netlify | `netlify` | Deploy started, succeeded, failed | Live card keyed by deploy id. A failure is urgent. See [what is unverified](#what-is-not-verified) |
| Railway | `railway` | Deployment status changes | Live card keyed by deployment id. A failure is urgent. A crash gets its own card. See [what is unverified](#what-is-not-verified) |
| CircleCI | `circleci` | `workflow-completed`, `job-completed` | Ping. A failed workflow or job is urgent |
| Sentry | `sentry` | Issue alert triggered (`event_alert`) | Ping |
| | | Metric alert: critical, warning, resolved | Ping. Critical is urgent |
| | | Issue created, resolved | Ping |
| Linear | `linear` | Issue created | Ping |
| | | Issue status changed | Ping |
| | | Comment created | Ping |

Anything else a provider sends is answered `202 {"ignored": true, "reason": "..."}`
and not forwarded, so the provider does not retry and does not report an error.
Notable cases: a pull request closed without merging, a workflow run that is
waiting for approval, and any event type not in the table.

## Setting up each provider

In every case the URL is `https://<your-worker-host>/<provider>/ROOMCODE/SECRET`,
and the content type must be JSON. If you set a signature secret in the provider,
the shared deployment cannot check it. See [Signatures](#signatures).

### GitHub

1. In the repository, open Settings, then Webhooks, then Add webhook. (An
   organization has the same page under its own Settings.)
2. Payload URL: `https://<your-worker-host>/github/ROOMCODE/SECRET`
3. Content type: `application/json`. The form-encoded type is not supported.
4. Choose "Let me select individual events" and tick **Pull requests**,
   **Issues**, **Releases** and **Workflow runs**. Leave the others off.
5. Add webhook. GitHub sends a `ping`; the Worker answers it with 200.

GitHub Enterprise Server sends the same events, but its links are left out,
because the Worker only links to github.com. A pull request closed without a
merge sends nothing.
A re-run of a workflow gets its own card (`github:run:<id>:<attempt>`), because
a card that has ended cannot start again.

### GitLab

1. In the project, open Settings, then Webhooks, then Add new webhook. (A group
   has the same page.)
2. URL: `https://<your-worker-host>/gitlab/ROOMCODE/SECRET`
3. Tick **Merge request events**, **Pipeline events** and **Deployment events**.
4. Leave SSL verification on.
5. Add webhook, then use Test to send a sample.

GitLab.com and self-managed instances both work. Links to any https host are
passed through, since a self-managed instance can be on any domain. A link that
is plain http is left out.

### Vercel

1. In the team's settings, open Webhooks. (Account webhooks need a Pro or
   Enterprise team. An integration can also set a webhook URL in the
   Integration Console.)
2. Tick **Deployment Created**, **Deployment Succeeded**, **Deployment Error**
   and **Deployment Cancelled**.
3. Choose the projects, enter `https://<your-worker-host>/vercel/ROOMCODE/SECRET`
   as the endpoint, and create the webhook.

Vercel shows the webhook's secret once, in the "Webhook Created" dialog. Keep it
if you plan to self-host with signature checking. Only the current payload
format is supported, not the legacy one (types like `deployment-ready`).

### Netlify

1. In the project, open Project configuration, then Notifications, then Deploy
   notifications, and add an **Outgoing webhook**.
2. Add one for each of the events **Deploy started**, **Deploy succeeded** and
   **Deploy failed**, all with the same URL:
   `https://<your-worker-host>/netlify/ROOMCODE/SECRET`
   (Netlify's page does not say whether one notification can cover several
   events. If yours can, one is enough.)
3. Optionally set a JWS secret token, for self-hosting with signature checking.

Netlify does not say which event a request is for, so the Worker reads the
deploy's `state`. Other events (deploy locked, restored, deleted and so on) are
not translated, but they can arrive with a state the Worker does translate, so
enable only the three events above.

### Railway

1. In the project, open Settings, then Webhooks, and enter
   `https://<your-worker-host>/railway/ROOMCODE/SECRET`.
2. Choose the events to receive (deployment status changes).
3. Save, and use Test Webhook to try it.

Railway does not sign its webhooks. For self-hosting you can add a custom header
named `X-Webhook-Secret` to the webhook and set the same value as
`RAILWAY_WEBHOOK_SECRET` on the Worker.

### CircleCI

1. In the CircleCI app, select your organization, then Projects, open the
   project's Project Settings, and choose Webhooks, then Add Webhook. You need
   to be an organization admin.
2. URL: `https://<your-worker-host>/circleci/ROOMCODE/SECRET`. Leave certificate
   validation on.
3. Tick **Workflow Completed**. Tick **Job Completed** only if you want a Ping
   for every job, since a pipeline with ten jobs sends ten.
4. Optionally set a secret token, for self-hosting with signature checking.

### Sentry

Sentry webhooks come from an integration, not from the project's legacy
"Webhooks" plugin, which sends a different body and is not supported.

1. In Sentry, open Settings, then Developer Settings, and create an internal
   integration.
2. Set its Webhook URL to `https://<your-worker-host>/sentry/ROOMCODE/SECRET`.
3. Turn on the integration's alert action, and in its Webhooks section tick
   **issue**. Sentry may ask for read access to issues and events.
4. In your alert rules (issue alerts and metric alerts), add the action
   "Send a notification via" and pick the integration.
5. The integration's Client Secret is what Sentry signs with, for self-hosting
   with signature checking.

Sentry gives a webhook one second to answer. If PingRoom is slower than that,
Sentry records a timeout even though the Ping is usually delivered.

### Linear

1. In Linear, open Settings, then API, then New webhook. Only workspace admins
   can do this.
2. URL: `https://<your-worker-host>/linear/ROOMCODE/SECRET`
3. Tick **Issues** and **Comments**. Choose the teams.
4. The webhook's detail page shows its signing secret, for self-hosting with
   signature checking.

An issue update is only sent on when the status changed. Other updates, removals
and every other resource type are ignored.

## Signatures

By default the only protection is the one PingRoom already has: the secret in
the URL. That is the same as sending to the PingRoom webhook directly.

A provider can also sign each request. If the Worker has a secret configured for
a provider, it checks that provider's documented signature over the raw request
body, in constant time. A missing or wrong signature is answered with `401` and
nothing is forwarded. A provider with no secret configured is not checked.

| Provider | Worker variable | Scheme |
|---|---|---|
| GitHub | `GITHUB_WEBHOOK_SECRET` | `X-Hub-Signature-256`: `sha256=` and the hex HMAC-SHA256 of the body |
| GitLab | `GITLAB_WEBHOOK_SIGNING_TOKEN` | Standard Webhooks: `webhook-signature` `v1,<base64>` over `{webhook-id}.{webhook-timestamp}.{body}`, key is the base64 part of the `whsec_` token, timestamp within five minutes |
| GitLab | `GITLAB_WEBHOOK_SECRET` | The older secret token, compared with `X-Gitlab-Token`. This is a plain shared token, not a signature, so it does not cover the body. If both variables are set, both must pass |
| Vercel | `VERCEL_WEBHOOK_SECRET` | `x-vercel-signature`: hex HMAC-SHA1 of the body |
| Netlify | `NETLIFY_WEBHOOK_SECRET` | `X-Webhook-Signature`: an HS256 JWS whose `iss` is `netlify` and whose `sha256` claim is the hex SHA-256 of the body |
| Railway | `RAILWAY_WEBHOOK_SECRET` | Railway does not sign. This is the value of a custom `X-Webhook-Secret` header you add, so it does not cover the body |
| CircleCI | `CIRCLECI_WEBHOOK_SECRET` | `circleci-signature`: the `v1=` entry, hex HMAC-SHA256 of the body. Only v1 is read |
| Sentry | `SENTRY_WEBHOOK_SECRET` | `Sentry-Hook-Signature`: hex HMAC-SHA256 of the body under the integration's Client Secret |
| Linear | `LINEAR_WEBHOOK_SECRET` | `Linear-Signature`: hex HMAC-SHA256 of the body, and the body's `webhookTimestamp` within a minute |

A secret that is set but unusable (for example a GitLab signing token that is
not valid base64) fails every request. It never switches checking off.

**The shared hosted deployment cannot check signatures.** Each person has their
own secret in each provider, and the shared Worker holds none of them, because
it stores nothing about its users. If you set a signing secret in GitHub while
using a shared deployment, nothing breaks, but nothing verifies it either.
Self-host the Worker if you want signatures checked: one deployment, your own
secrets.

## Self-hosting

You need Node 20 or later and a Cloudflare account.

```sh
git clone https://github.com/pingroom/integrations.git
cd integrations
npm install
```

Choose where it is served. `wrangler.toml` has no `routes` block, on purpose.
Add a route or custom domain for a zone you own, or use the `workers.dev`
address Cloudflare gives a deployed Worker. Then deploy:

```sh
npx wrangler deploy
```

Add signature secrets for the providers you use (all optional):

```sh
npx wrangler secret put GITHUB_WEBHOOK_SECRET
npx wrangler secret put GITLAB_WEBHOOK_SIGNING_TOKEN
# ...and so on from the table above
```

Do not put secrets in `[vars]`: that section is plain text and gets committed.

By default the Worker forwards to `https://api.pingroom.io`. To point it at
your own PingRoom API, set `PINGROOM_API_BASE` to that origin (no path):

```toml
[vars]
PINGROOM_API_BASE = "https://pingroom.example.com"
```

An `http://` base is accepted only for localhost, for local development. If
`PINGROOM_API_BASE` is set to anything else unusable, every request is answered
with a 500 and nothing is sent.

Develop locally:

```sh
cp .dev.vars.example .dev.vars   # optional
npm run dev                      # wrangler dev
npm test                         # vitest
npm run typecheck                # tsc --noEmit
```

## What the Worker does and does not do

- The only host it calls is the `PINGROOM_API_BASE` origin. No header, path
  segment or body field can change the destination. `ROOMCODE` and `SECRET` must
  be 1 to 64 and 1 to 128 characters of letters, digits, `-` and `_`; anything
  else is a 400 before a URL is built. Redirects from PingRoom are not followed.
- It stores nothing. It never logs a secret, a URL or a body, and writes no log
  lines at all.
- It accepts `POST` on `/{provider}/{roomCode}/{secret}` and answers `GET /` and
  `GET /healthz` with a small JSON status. A body larger than 1 MB is refused
  with 413 without being read in full.
- Text is cleaned before it is sent: control characters and line breaks are
  removed, the markdown link `[label](url)` keeps only its label (a third party
  cannot hide a URL behind a label), and text is clipped on a grapheme boundary
  with an ellipsis, never rejected.
- A link is sent only if it is https and on a host the provider owns: github.com,
  vercel.com, netlify.com or netlify.app, circleci.com, linear.app. GitLab and
  Sentry can be self-hosted, so any https host is accepted for those two.
- Every Ping carries an `Idempotency-Key`: the provider's own delivery id where
  there is one, so a retried delivery is not sent twice, and otherwise a SHA-256
  of provider, event, object id and state.
- Its `User-Agent` is `pingroom-integrations/<version>`. It does not send an
  `X-PingRoom-Delivery` header or a `PingRoom-Webhook/` agent, because PingRoom
  treats those as its own outgoing webhooks.

## Answers

PingRoom's own answer is passed through for 2xx and 4xx, with its status and JSON
body, so a provider's delivery log shows PingRoom's reason (`invalid_secret`,
`room_not_found`, `cooldown_active` and so on). `Retry-After` is kept on a 429.

| Status | Meaning |
|---|---|
| 2xx | PingRoom took it. The body is PingRoom's |
| 202 | Understood, not translated. `{"ignored": true, "reason": "..."}` |
| 200 | GitHub `ping`. `{"ignored": true, ...}` |
| 400 | `invalid_path`, `invalid_json`, `invalid_payload` (a needed field is missing) |
| 401 | `invalid_signature` (only when a secret is configured) |
| 404 | `unknown_provider`, or the path is not `/{provider}/{roomCode}/{secret}` |
| 405 | Wrong method |
| 413 | Body over 1 MB |
| 4xx from PingRoom | Passed through unchanged |
| 502 | PingRoom unreachable, too slow, redirected, answered 5xx, or answered something that is not a JSON object |
| 500 | `PINGROOM_API_BASE` is unusable, or an unexpected error |

Things PingRoom itself does that you may notice:

- An ordinary Ping on a webhook is subject to the webhook's cooldown (5 seconds
  by default). A second Ping inside it is answered 429 `cooldown_active` and not
  delivered. Live cards are not subject to it, but are limited to about six
  updates a minute per card and ten new cards a minute.
- A card that starts with a `done` or `failed` event (because you only enabled
  the completion events) is a one-shot alert instead of a card.
- A card's end is final. PingRoom ignores a second ending, so the Worker gives
  a Railway crash its own card.
- `is_urgent` is accepted on ordinary Pings. On a live card PingRoom does not
  read it, but a card that ends in `failed` is delivered time-sensitive anyway.
  The Worker still sets it on failed cards.
- Incoming webhooks are a PingRoom plan feature. See PingRoom for what your plan
  includes.

## What is not verified

Each provider file begins with the documentation URLs read and the date. Where a
provider's documentation could not support something, it is listed here.

- **Netlify.** The documentation says the body is "a JSON representation of the
  object relevant to the event" and gives neither an example nor a list of
  `state` values. The Worker reads the deploy object's `state` and maps
  `building`, `ready` and `error`. The deploy page URL
  (`{admin_url}/deploys/{id}`) is inferred. Netlify has no delivery id, so the
  idempotency key is a hash.
- **Railway.** The documentation shows only the type `Deployment.failed` (and
  its own example pairs it with `details.status` "SUCCESS", so the Worker reads
  only the type). The other type strings (`building`, `deploying`, `success`,
  `succeeded`, `deployed`, `active`, `crashed`) are the deployment state names
  from the same documentation put into the same pattern. A success type that is
  spelled another way is ignored. The payload has no link.
- **CircleCI.** The reference does not list the possible workflow and job
  statuses. The Worker handles `success`; `failed`, `error`,
  `infrastructure_fail`, `timedout`, `terminated-unknown`; and `canceled`.
  Other statuses are ignored.
- **Vercel.** Vercel publishes field tables and no example JSON, so the test
  fixtures are built from the tables. Branch and commit text are not shown,
  because the `meta` map is not documented.
- **Linear.** The documentation's only example is a Comment. Issue fixtures are
  built from the field list in Linear's own SDK.
- **GitHub, GitLab, Sentry, CircleCI** test fixtures are the providers'
  documented examples; a few are changed to cover another action or status. The
  header of each test file says which.
- **Signature checks** are covered by known-answer vectors where a provider
  publishes them (GitHub, CircleCI) and by vectors computed outside this
  project for the rest. None was run against a live delivery from the provider.
- **Reading time.** Everything above was read on 2026-11-11. These services
  change their payloads; treat a fixture that no longer matches as a bug.

## Your GitHub notifications

The webhook Worker covers events on repositories you administer. Your own GitHub
inbox (an @mention, a review request, an issue assigned to you, in any
repository) has no webhook. GitHub offers it only as an API to poll. The second
Worker here, `pingroom-github-inbox` (`wrangler.inbox.toml`), polls it with your
token and sends each new notification to a room as a Ping.

```
GitHub /notifications  <--GET every minute--  inbox Worker  --POST-->  https://api.pingroom.io/api/webhooks/{roomCode}/{secret}
```

It is self-hosted and belongs to one person: one deployment holds one token and
one room's webhook URL.

### Setting it up

1. Create a **classic** personal access token with only the **notifications**
   scope: GitHub Settings, Developer settings, Personal access tokens, Tokens
   (classic), Generate new token (classic), or open
   <https://github.com/settings/tokens/new?scopes=notifications&description=PingRoom%20inbox>.
   GitHub's notifications API does not accept fine-grained tokens. The scope
   also allows marking notifications read and changing subscriptions; the
   Worker never does either.
2. In PingRoom, add an incoming webhook to the room the Pings should go to, and
   copy its URL (`https://api.pingroom.io/api/webhooks/ROOMCODE/SECRET`).
3. Deploy, then set both secrets:

   ```sh
   npm install
   npm run deploy:inbox
   npx wrangler secret put GITHUB_TOKEN -c wrangler.inbox.toml
   npx wrangler secret put PINGROOM_WEBHOOK_URL -c wrangler.inbox.toml
   ```

Within a minute the room gets **GitHub inbox connected**. From then on each new
notification arrives as a Ping. Nothing that was already in the inbox is sent.

### What you get

| Reason | Title |
|---|---|
| `mention` | You were mentioned · mobile#42 |
| `team_mention` | Your team was mentioned · mobile#42 |
| `review_requested` | Review requested · mobile#7 |
| `assign` | Assigned to you · mobile#42 |
| `approval_requested` | Approval requested · mobile |
| `security_alert` | Security alert · mobile |
| `author`, `comment`, `manual`, `state_change` | Update · mobile#42 |
| `invitation`, `agent_session_finished`, `member_feature_requested`, `security_advisory_credit` | their own short label |
| `subscribed`, `ci_activity` | Update, Workflow run (off by default) |

The message is the issue or pull request title and who wrote the latest comment,
with the comment's first words (quoted lines and HTML comments left out), for
example `Fix the cooldown · sam: can you look at the retry logic?`. A review
request, approval request, security alert or invitation shows the author instead
of a comment. The button opens the comment, issue, pull request, release or run
on github.com.

- **Which reasons.** By default every reason except `subscribed` (every thread
  in every repository you watch) and `ci_activity` (every workflow run you
  trigger; the webhook Worker's live cards suit runs better). Set
  `GITHUB_REASONS` to `all`, or to a list such as
  `mention,team_mention,review_requested,assign`:

  ```toml
  [vars]
  GITHUB_REASONS = "mention,review_requested"
  ```

- **Only unread, only new.** A notification you read on GitHub before the next
  poll is not sent. A thread is sent again only when it has new activity.
- **Bursts.** Up to five new notifications in one poll are sent one by one. More
  than five: the four most important (mentions, team mentions, review requests,
  assignments first) one by one, and one **N more on GitHub** Ping for the rest.
- **Cooldown.** A PingRoom webhook takes one Ping per cooldown, 5 seconds by
  default. The Worker waits it out between Pings. Lower the webhook's cooldown
  (0 to 60 seconds, in the webhook's settings) if bursts feel slow.
- **When something is wrong.** A token GitHub refuses (wrong, expired, revoked, or
  fine-grained) gets one urgent **GitHub inbox stopped** Ping saying why, not one
  a minute. A Ping PingRoom cannot take (unreachable, a 5xx, the room or webhook
  missing or disabled) is kept and retried every minute for up to a day, under
  the same `Idempotency-Key`, so a retry never sends it twice. A Ping PingRoom
  refuses as invalid is dropped.

### What the inbox Worker does and does not do

- With your token it calls only `https://api.github.com`. A URL taken from a
  GitHub response is fetched only if it is on that origin, and redirects are not
  followed. It calls PingRoom only at `PINGROOM_API_BASE`, and
  `PINGROOM_WEBHOOK_URL` must be on that origin.
- It polls the way GitHub asks: once a minute at most, never more often than
  GitHub's `X-Poll-Interval`, and with `If-Modified-Since`, so a quiet inbox is
  a `304` that does not count against the rate limit. It waits out a rate limit.
- It changes nothing on GitHub. Nothing is marked read.
- Its state lives in one Durable Object, so two runs cannot both send a thread.
  It holds a hash of the token, the id and update time of threads changed in
  the last two hours, and up to 20 Pings PingRoom has not yet taken. It never
  stores the token or the webhook URL. A new token starts over, with a new
  "connected" Ping.
- Unlike the webhook Worker it writes status lines (`npm run tail:inbox`):
  counts and status codes, never the token, the URL or notification text.
- It has no HTTP surface: no route, no workers.dev address, no fetch handler.

Develop locally with the secrets in `.dev.vars` (see `.dev.vars.example`):

```sh
npm run dev:inbox
curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"   # run one poll
```

The first poll after a deploy may wait up to a minute for the cron. GitHub's
reference for `GET /notifications` (read 2026-11-26) has no example body, so the
test threads are built from its field list. GitHub documents `subject.url` and
`latest_comment_url` as always present; the Worker also handles them missing.

## Tests

```sh
npm test
npm run typecheck
```

There is one fixture file per provider event under `test/fixtures/<provider>/`,
and the tests assert the exact body sent to PingRoom for each, plus clipping,
link filtering, signatures, ignored events, bad JSON, oversized bodies, unknown
providers, and that the forward URL can only be the configured origin. The inbox
Worker's tests run the poller against a fake GitHub and a fake PingRoom: the
first poll, the exact Ping for each kind of thread, conditional polling and
`X-Poll-Interval`, the reason filter, bursts, the cooldown, retries and expiry,
token problems, rate limits, and that the token goes nowhere but
api.github.com. PingRoom and GitHub are faked; no test touches the network.

## License

MIT. See [LICENSE](LICENSE).
