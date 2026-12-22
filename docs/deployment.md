# Production deployment (online stack)

`scenarios/axn-term-online` is a **development** stack (Keycloak
`start-dev` with `admin/admin`, demo users, a root gateway on the raw Docker
socket, a Vite dev server). Do not expose it. Production uses
[`deploy/compose.prod.yaml`](../deploy/compose.prod.yaml).

## What the production template does

| Concern | Production template |
| --- | --- |
| Keycloak | `start` (prod mode) on PostgreSQL, `KC_HOSTNAME=https://<host>/auth`, `KC_PROXY_HEADERS=xforwarded`, realm imported without users |
| Secrets | No defaults: every secret is `${VAR:?}`; compose refuses to start while one is unset |
| Gateway | Image user `app` (UID 1654), `ASPNETCORE_ENVIRONMENT=Production`, read-only root fs, all caps dropped, no curl in the image; its state (server id, admin capability grants) on the `gateway-data` volume |
| Docker API | `docker-socket-proxy` (pinned by digest) in front of the socket; only containers + volumes, `DOCKER_HOST=tcp://docker-proxy:2375` |
| Session hosts | Own `axn-term-sessions` network (egress allowed) shared only with the gateway — one network for all users unless `SESSION_HOST_NETWORK_MODE=per-user`; non-root (`PUID:PGID`) by default; `no-new-privileges` and all capabilities dropped with `SESSION_HOST_HARDENING=1` (opt-in); stopped after 24 h without a connection |
| Audit | Gateway audit trail as JSON lines on stdout; Keycloak login + admin events enabled in the realm template |
| Edge | Caddy as UID `AXN_RUN_UID`, automatic HTTPS, static web build, Keycloak admin console limited to `AXN_ADMIN_CIDRS`; the gateway takes the client address from Caddy's `X-Forwarded-For` only (`ForwardedHeaders__KnownProxies` = Caddy's fixed edge IP) |

Networks:

```
internet ─ caddy ──edge── keycloak ──kc-db── postgres
                    │
                 gateway (listens only on its edge IP)
                 │     └──docker (internal)── docker-proxy ── engine socket
                 └──sessions── session hosts ── egress
```

The gateway reaches each session host by container name on `sessions`; the
hosts cannot reach Keycloak (nor its management port 9000), PostgreSQL, the
socket proxy, or the gateway's port, because the gateway binds only
`AXN_GATEWAY_EDGE_IP`.

### Keeping users apart on the network

By default all session hosts share `axn-term-sessions`, so users can reach
each other's containers (see [Known limits](#known-limits)). To give every
user a network of their own, with only the gateway attached, set in
`deploy/.env`:

```
SESSION_HOST_NETWORK_MODE=per-user
AXN_DOCKER_PROXY_NETWORKS=1
```

The second line opens the socket proxy's `NETWORKS` section, which the
gateway needs to create, join and remove those networks. Before you do,
read [session-hosts.md](session-hosts.md#session-host-networks): Docker's
default address pools stop at about 30 networks (one per account with a
container) until `default-address-pools` is extended, and on podman the
mode needs the gateway on the engine socket directly, not behind this
proxy. Existing session hosts move to their own network on their user's
next connect (the container is recreated; home volumes are kept).

## Required settings

Copy `deploy/.env.example` to `deploy/.env` (`chmod 600`; it is gitignored)
and set:

| Variable | Meaning |
| --- | --- |
| `AXN_HOSTNAME` | Public DNS name; A/AAAA record must point at the host, ports 80+443 open |
| `ACME_EMAIL` | Contact for Let's Encrypt |
| `KC_BOOTSTRAP_ADMIN_USERNAME` / `KC_BOOTSTRAP_ADMIN_PASSWORD` | Temporary Keycloak admin (first start) |
| `KC_DB_PASSWORD` | PostgreSQL password for Keycloak |
| `AXN_WEB_DIST` | Directory with the built web frontend |
| `AXN_CADDY_DATA` | Directory for Caddy's certificates, owned by `AXN_RUN_UID` (default 1000) |
| `DOCKER_SOCK` | Engine API socket for the proxy (rootless podman/docker recommended) |

Optional: `AXN_ADMIN_CIDRS`, `AXN_IMAGE_TAG`, `AXN_EDGE_SUBNET` +
`AXN_GATEWAY_EDGE_IP` + `AXN_CADDY_EDGE_IP` (change together if the subnet
collides),
`DATA_MOUNT`, `SESSION_HOST_*` limits, `SESSION_HOST_NETWORK_MODE` +
`AXN_DOCKER_PROXY_NETWORKS` (default `shared` / `0`, see above),
`SESSION_HOST_GATEWAY_CONTAINER`, `SESSION_HOST_HARDENING` (default `0`),
`SESSION_HOST_ID_SOURCE` (`username` when unset; `deploy/.env.example`
sets `sub`, the right choice for a new deployment — see
[session-hosts.md](session-hosts.md#container-identity-and-secrets)),
`SESSION_HOST_IDLE_TIMEOUT_MINUTES`
(default 1440, `0` = never stop idle session hosts), `AXN_AUDIT_ENABLED`
(default `true`; passed to the gateway as `Audit__Enabled`) (see
[session-hosts.md](session-hosts.md)). Secrets can come from a secrets
manager that writes `deploy/.env` or exports the variables before `compose`.

## First deployment

```bash
# 1. Images (gateway + session host)
docker compose -f docker-compose.build.yml --profile server build gateway-image session-host-image

# 2. Web frontend — Vite bakes the URLs in at build time
VITE_KEYCLOAK_URL=https://$AXN_HOSTNAME/auth \
VITE_SHELL_WS_URL=wss://$AXN_HOSTNAME/gw/ws \
VITE_KEYCLOAK_REALM=axn-term VITE_KEYCLOAK_CLIENT_ID=axn-term \
  pnpm exec nx build web
sudo install -d /srv/axn-term/web && sudo cp -r dist/apps/web/. /srv/axn-term/web/   # check the nx output path

# 3. Caddy state dir
sudo install -d -o 1000 -g 1000 -m 0700 /srv/axn-term/caddy

# 4. Validate (fails on any missing secret), then start
docker compose --env-file deploy/.env -f deploy/compose.prod.yaml config -q
docker compose --env-file deploy/.env -f deploy/compose.prod.yaml up -d
```

Then, in the Keycloak console (`https://$AXN_HOSTNAME/auth/admin` from an
`AXN_ADMIN_CIDRS` address, or through an SSH tunnel:
`ssh -L 8080:172.31.250.x:8080 host` to the keycloak container's edge IP):

1. Create a permanent admin in the `master` realm, sign in with it, delete
   the bootstrap admin, and remove `KC_BOOTSTRAP_*` from `deploy/.env`
   (keycloak-init needs admin credentials; give it the new account's if you
   re-run it).
2. Create users in the `axn-term` realm (or connect an identity provider).

## TLS

Caddy obtains and renews certificates automatically for `AXN_HOSTNAME`
(HTTP-01 on port 80 / TLS-ALPN on 443). Certificates live in
`AXN_CADDY_DATA` — keep it across upgrades to avoid rate limits. Behind
another TLS terminator, replace the site address in `deploy/Caddyfile`
with `http://` and configure that proxy to send `X-Forwarded-*`. Caddy
then has to trust that proxy (`trusted_proxies` in the Caddyfile's global
`servers` block), or it replaces the client address with the proxy's; the
gateway keeps trusting Caddy alone.

The gateway believes forwarded headers from one peer only: Caddy, at the
fixed address `AXN_CADDY_EDGE_IP` (default `172.31.250.11`), passed to it
as `ForwardedHeaders__KnownProxies`. That address is what the per-client
rate limit on `/remote` and the `ip` field of the audit trail are built
on; Caddy overwrites whatever `X-Forwarded-For` a client sends. Session
hosts are on other networks, are not listed, and cannot reach the
gateway's port in the first place.

## Upgrade

```bash
git pull
docker compose -f docker-compose.build.yml --profile server build gateway-image session-host-image
# rebuild the web frontend if apps/web changed (step 2 above)
docker compose --env-file deploy/.env -f deploy/compose.prod.yaml up -d
```

Session hosts are created by the gateway, not compose: running ones keep
the old image until they are recreated (users reconnecting after a
`docker rm -f` of `axn-term-host-*`, or the in-app recreate). To bump
Keycloak, change `KEYCLOAK_IMAGE`, back up the `postgres-data` volume first
(`docker compose … exec postgres pg_dump -U keycloak keycloak > kc.sql`).

Capability grants made through `PUT /admin/users/{id}/capabilities` were
kept in memory only before this template stored them on `gateway-data`
(the gateway looked for them under `AXN_STATE_DIR`, which in its
container is a tmpfs or a path it cannot write, and reported success
either way). Grants made on an
older gateway are gone after its restart: set them again once.

## Audit logs

Two sources, both on container stdout:

- **Gateway** (`docker compose … logs gateway`): one JSON object per line
  with `"log":"audit"` for every session connect/disconnect, session-host
  spawn/start/recreate/reap and admin capability change — event list and
  fields in [session-hosts.md](session-hosts.md#audit-trail). The other
  gateway log lines are plain text; have the collector keep the lines that
  parse as JSON with `log == "audit"`. Size the logging driver's rotation
  (`max-size`/`max-file`) for the retention you need, or ship the stream.
- **Keycloak**: the realm template sets `eventsEnabled` (login events —
  logins, failures, logouts, token errors — kept 90 days in its database,
  and logged through the `jboss-logging` listener) and
  `adminEventsEnabled` (who changed which user/client/role; without the
  request bodies). View them under *Realm → Events*. `--import-realm`
  never touches an existing realm: on a deployment that already has the
  `axn-term` realm, switch both on under *Realm settings → Events*.

## Idle session hosts

The gateway stops a session host after
`SESSION_HOST_IDLE_TIMEOUT_MINUTES` (default 1440) without any connection
from its user and starts it again on the next connect; home and nix
volumes are untouched, running processes are not preserved
([session-hosts.md](session-hosts.md#idle-session-hosts)). For this the
socket proxy allows listing and stopping containers (`ALLOW_STOP: 1`).

## Known limits

- **Users can reach each other's ports unless per-user networks are on.**
  With the default `SESSION_HOST_NETWORK_MODE=shared`, every session host
  is on `axn-term-sessions`: whatever one user binds to a port in their
  shell is reachable from every other user's container, and the hosts
  share a layer-2 segment. The per-container secret covers only the
  session-host port. Set `SESSION_HOST_NETWORK_MODE=per-user`
  ([above](#keeping-users-apart-on-the-network)) for any deployment whose
  users do not trust each other.
- **A reused user name inherits the old home unless ids come from `sub`.**
  With `SESSION_HOST_ID_SOURCE=username` (the default when the variable
  is unset) container and home volume are named after
  `preferred_username`: delete an account, create one with the same name,
  and the new account gets the old one's container and files. Set
  `SESSION_HOST_ID_SOURCE=sub` on a new deployment; an existing one has to
  copy its volumes first
  ([session-hosts.md](session-hosts.md#moving-an-existing-deployment-to-sub)).
  Until then, remove a deleted user's container and volumes by hand
  (`docker rm -f axn-term-host-<name>`, `docker volume rm …-<name>`).
- **Per-user networks widen what the socket proxy admits.** They need the
  proxy's whole `NETWORKS` section; a compromised gateway could then
  attach any container to any network on the engine (the Keycloak
  database's included). That is no more than it can already do through
  `POST /containers/create`, see the next point.
- **The socket proxy filters endpoints, not request bodies.** A
  compromised gateway can still `POST /containers/create` with
  `Privileged` or host bind mounts. It also filters by section, not by
  verb: with `CONTAINERS` and `POST` on, every `/containers/*` call is
  admitted (stop, kill, restart included), whatever
  `ALLOW_STOP`/`ALLOW_RESTARTS` say. Run the engine rootless (podman or
  rootless docker) or put session hosts under kata
  (`SESSION_HOST_RUNTIME=kata`) so that container creation is not host
  root.
- A root session host (`SESSION_HOST_USER=0:0`, which home volumes need)
  under the default runtime runs its entrypoint and service as root on
  the host kernel, with a reduced capability set. The gateway logs a
  warning for it; use kata or a rootless engine there.
- The proxy itself runs as root in its container to open the socket; it
  has no published port, a read-only fs and sits on an internal network.
- Session hosts have unrestricted egress, including to the host's public
  address (they see Caddy like any internet client) and to other services
  on the host. Firewall the `axn-term-sessions` bridge (in per-user mode:
  the `…-net` bridges) if that matters.
- PostgreSQL's entrypoint starts as root to fix data-dir ownership, then
  drops to `postgres`.
