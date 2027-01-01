# Private room metric sync

**Keep `PINGROOM_METRIC_SYNC_ENABLED` off until setup and end-to-end verification are complete.** The mobile catalog provides metric templates. Hosted consent, project discovery, account linking and automatic provider revocation are still pending.

This Node service runs separately from the webhook Worker. Each connection sends one numeric reading to a private room in PingRoom.

## Try a public preview

Run these commands from this directory with Node 22.13 or later. The preview calls GitHub directly and needs no Oracle account or database.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm run build
node dist/src/cli.js catalog
printf '%s' '{"provider":"github","project":"pingroom/cli","metric":"stars"}' | node dist/src/cli.js preview
```

Set `METRIC_TEST_PG_BIN` to the directory containing `initdb` and `pg_ctl` for the temporary PostgreSQL tests. They run as a non-root user and skip if the tools are unavailable. KMS tests use a simulated service.

## Configure Oracle KMS in Frankfurt

1. Use a dedicated compartment and an operator profile for setup. Check [Oracle's free limits](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) and tenancy-wide usage, including existing HSM key versions. Preview the changes first.

   ```sh
   npm run provision -- --config /run/secrets/oci-config --profile PINGROOM_SETUP \
     --tenancy "$TENANCY_OCID" --compartment "$COMPARTMENT_OCID"
   ```

2. **Check capacity manually. The flags don't enforce a spending cap.** Append `--apply --free-tier-verified` to create the default vault. Once the vault is active, rerun the same command to create one hardware-protected AES-256 key. Both resources use the name `pingroom-metrics`. Rerun until the result is `ready`. Automatic rotation is off. Check capacity before rotating and keep the key versions needed to decrypt existing records.
3. Grant intake encrypt access and the scheduled worker encrypt and decrypt access to this key. Neither role needs management permissions. Mount a separate named signing profile for each role. Set `SYNC_OCI_CONFIG` to its absolute file path and `SYNC_OCI_PROFILE` to its name. Copy `endpoint` and `keyId` from the `ready` result into `SYNC_KMS_ENDPOINT` and `SYNC_KMS_KEY_ID` respectively. Run `node dist/src/cli.js check-kms` as the worker to verify a round trip with random test data.

## Configure storage

Apply [schema.sql](schema.sql) in a separate PostgreSQL or CockroachDB database using the roles described there. Set `SYNC_DB_HOST`, `SYNC_DB_NAME`, `SYNC_DB_USER`, `SYNC_DB_PASSWORD` and `SYNC_DB_PORT` (default 26257). Set `SYNC_DB_CA` to a CA file for a private issuer. TLS verification is required. Keep the database, backups and signing keys inaccessible to the public API, agents and panel.

## Select a source

Run the CLI only from a trusted service. Never expose it as an unauthenticated endpoint. Pipe private JSON input from a protected process. Keep secrets out of arguments, shell history, diagnostics, tracing and app analytics. Verify provider permissions separately. Token prefixes cannot establish scopes.

| Provider | Project input | Available readings and access |
| --- | --- | --- |
| RevenueCat | Project ID beginning with `proj` | Active subscriptions, MRR in USD and active trials with a read-only OAuth access token |
| Stripe | Literal `account` | Successful PaymentIntents created since UTC midnight. Use a restricted read key. Counts at the search limit are rejected. |
| Firebase and Google Analytics | Numeric GA4 property ID | Active users, new users and sessions today in the property time zone with a Google Analytics read-only access token |
| GitHub | `owner/repository` | Stars, open issues and open pull requests for public repositories without a token |
| Supabase | Project reference | API request count with a fine-grained management token for usage analytics |
| Vercel | `team_ID/prj_ID` | Latest ready deployment's build duration in seconds with deployment read access |
| Sentry | `org-slug/numeric-project-id` | Accepted error events over 24 hours with stats read access |
| Cloudflare | Zone ID | Today's requests and decimal GB since UTC midnight with zone analytics read access. Adaptive counts can be estimates. |

## Connect and schedule a metric

1. Preview a source with `provider`, `project`, `metric` and, when needed, `token`. Use `catalog` for exact names. Confirm the value and who can see it with the room owner. Match the blank metric's numeric format and unit to the preview.
2. Apply the Laravel migration and enable sync only in a verified environment. The worker currently targets `https://api.pingroom.io/api`. The room owner must use their own session to call `POST /rooms/{inviteCode}/metrics/{key}/sync`. The response grants access to one metric. Reissuing the grant invalidates the old one.
3. Pipe a JSON object into `node dist/src/cli.js connect`. Set `source` to the preview input, `destination` to the full grant response and `confirmPublish` to `true`. If enrollment fails, revoke the grant. Only the worker database retains the encrypted job. Each save uses a fresh data key bound to the owner, metric and provider. Oracle wraps the data key. The worker can access plaintext in memory.
4. Schedule `node dist/src/cli.js tick`. Each run claims up to 20 jobs. Success schedules another read after 15 minutes. Temporary failures retry after five minutes. Check paused jobs before reconnecting. The timestamp records collection time. Provider response bodies and project IDs stay out of the room.

## Disconnect a metric

1. First, have the owner call `DELETE /rooms/{inviteCode}/metrics/{key}/sync` to clear the reading and block late writes. Local removal alone cannot stop an in-flight request.
2. Revoke access at the provider.
3. Pipe the grant's `owner_id` and `metric_id` as a JSON object into `node dist/src/cli.js remove` to erase the encrypted row. This also works for paused jobs. Active jobs remove themselves when PingRoom returns HTTP 410.

## Renew short-lived tokens

The RevenueCat refresh path accepts a rotating `refreshToken` and an `expiresAt` timestamp in Unix seconds for a grant issued to the configured PingRoom client. The initial OAuth flow and client metadata endpoint still need deployment. Never share a rotating refresh token across jobs.

The worker sets `refresh_pending` before contacting RevenueCat. If rotation stops before the new pair reaches storage, the worker won't reuse the old token. Disconnect and reconnect the source once its lease expires.
