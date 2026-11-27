# Certificate for unidash.crimsoni.com

Audience: whoever owns the Crimson Interactive AWS account, plus the UniDash operator.

## Where things stand

UniDash runs as the Docker Compose stack, and the `web` container terminates
TLS itself. What it serves is decided once, when the container starts, by
`deploy/compose/web-tls.sh`:

| Item | State |
|---|---|
| Where the certificate goes | `web/tls/unidash.crt` (leaf first, then the intermediates) and `web/tls/unidash.key` in the stack's `settings` Docker volume, put there with `docker compose run --rm -T settings put ...` (below). Mounted read-only into `web`. Not a folder in the checkout: a host folder can be deleted under a running stack, and on 2026-09-23 one was |
| In place today | a hand-made **self-signed** certificate for `unidash.crimsoni.com`, `unidash` and the host's IP, trusted only on machines where someone added it by hand. So browsers elsewhere warn and HSTS stays off until one of the paths below replaces it |
| What `web` serves with nothing there (or only one of the two) | a 30-day **self-signed** certificate for `UNIDASH_HOSTNAME`, with a warning on every start. So the stack runs before the real certificate exists; every browser warns |
| A mismatched pair | refused: `web` does not start, rather than failing every handshake |
| A certificate that does not name the host | served, with a warning in the log naming each missing name |
| HSTS | switched on automatically (one year) once the served certificate names `UNIDASH_HOSTNAME` and is not self-signed. Off for the fallback, so it cannot lock anyone out |
| Renewal | put both files again, then **`docker compose restart web`** - the certificate is read at container start only |
| TCP 443 between VLANs | already permitted |
| `unidash.crimsoni.com` DNS record | must point at the Docker host (see "Remaining work") |

What is being served right now, and whether HSTS is on:

```bash
docker compose logs web | grep unidash-tls
```

A self-signed certificate - the one in place, or the fallback - is why
browsers say "not secure" until a real certificate is in place. Nothing else is wrong with the TLS setup: TLS 1.2 and
1.3 only, nginx's cipher defaults for those, and port 80 only redirects.

## Why the AWS wildcard does not solve this

`crimsoni.com` already has a public wildcard certificate for `*.crimsoni.com`,
issued by Amazon and valid until 1 March 2027. It covers the name we want.

It is still not usable here. An Amazon-issued certificate on a Route 53 domain is
almost certainly held in AWS Certificate Manager, and ACM never releases the private
key. It can be attached to a load balancer or a CloudFront distribution, never
copied onto our own nginx. Confirm with the AWS owner before ruling it out, but plan
as if the answer is no.

## Recommended path: Let's Encrypt over DNS-01

`crimsoni.com` is delegated to Route 53. That makes the DNS-01 challenge fully
automatable, which matters because Let's Encrypt certificates last 90 days and must
renew unattended.

DNS-01 is the right challenge here because it never requires the dashboard to be
reachable from the internet. The validation happens entirely in DNS, so an
internal-only host can hold a publicly trusted certificate.

The result is trusted by every device with no client-side install: phones, Macs,
personal laptops, contractors. That is the property an internal CA cannot give you.

### What the AWS owner needs to provide

An IAM credential scoped to the `crimsoni.com` hosted zone and nothing else.
Replace `ZONEID` with the real hosted zone ID:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow",
      "Action": "route53:GetChange",
      "Resource": "arn:aws:route53:::change/*" },
    { "Effect": "Allow",
      "Action": ["route53:ChangeResourceRecordSets", "route53:ListResourceRecordSets"],
      "Resource": "arn:aws:route53:::hostedzone/ZONEID" }
  ]
}
```

This permits creating and deleting the `_acme-challenge` TXT record in one zone.
It cannot read or change anything else in the account.

### Issuing, from the Docker host

```bash
docker run --rm \
  -v /srv/unidash/letsencrypt:/etc/letsencrypt \
  -e AWS_ACCESS_KEY_ID=... -e AWS_SECRET_ACCESS_KEY=... \
  certbot/dns-route53 certonly \
    --dns-route53 \
    -d unidash.crimsoni.com \
    --agree-tos -m ops@crimsoni.com --non-interactive
```

Certbot generates its own key and renews on its own schedule, so no CSR made
elsewhere is used on this path.

Then hand the result to the stack - the full chain as the certificate, so
browsers that have not cached the intermediate still trust it - and restart
`web`, which is when it reads them. Run this from any copy of the repository
on the Docker host (compose needs `docker-compose.yml` to find the stack);
`settings put` copies each file from stdin into the `settings` volume, and
`-T` is what lets stdin through:

```bash
LIVE=/srv/unidash/letsencrypt/live/unidash.crimsoni.com
sudo cat "$LIVE/fullchain.pem" | docker compose run --rm -T settings put web/tls/unidash.crt
sudo cat "$LIVE/privkey.pem"   | docker compose run --rm -T settings put web/tls/unidash.key
docker compose restart web
docker compose logs web | grep unidash-tls      # "serving the mounted certificate", "HSTS on"
```

(`sudo cat` because certbot keeps `live/` readable by root only.) Put both
files every time, even if only one changed: `web` refuses to start on a
certificate and key that are not a pair, rather than failing every handshake.

Renewal is the same four steps after `certbot renew`, which is a no-op until
30 days before expiry, so running it daily is safe. Run that sequence from the
same place the host runs its other scheduled jobs (a systemd timer, say).
The stack alerts on the expiry of the certificate it is serving:
`UniDashCertificateExpiring` (warning) inside 30 days and
`UniDashCertificateExpiringSoon` (critical) inside 7 - a certificate that
expires takes the site down for everyone at once. They read what the web
front serves, so they clear only after `docker compose restart web`, not when
the new files are put in the settings volume. The self-signed fallback never
fires them.

### Surviving the move to a new machine

The certificate is bound to the name, not the address. There are no IP SANs
anywhere in this design, deliberately. Moving the stack means copying
`/srv/unidash/letsencrypt` (and the `settings` volume, which holds the
installed copy - OPERATIONS.md, "The settings volume") and repointing one DNS
A record. The
certificate keeps working; no browser notices.

## Fallback: the internal AD CS CA, and how approval works there

`cipl-CIPL-TANGO-CA` can sign a CSR for the name directly. Its root is
distributed to every domain member through Active Directory, so domain-joined
machines trust what it signs.

Use this only if the AWS credential is refused. It fails for anything not joined to
the domain, which includes every phone and every personal laptop.

**Let's Encrypt has no approval step at all.** Nobody signs off on anything. Proving
control of the DNS zone *is* the approval, and issuance takes seconds. If the question
is "who approves this", on that path the answer is whoever grants the IAM credential,
and that happens once.

AD CS is the only path with a real approval queue. It has three distinct steps,
usually performed by two different people.

### Step 1, make a key and a CSR, and submit it. You do this.

On the Docker host, so the key never leaves it. Keep the key in a private
working directory until the certificate comes back - putting it into the
stack now would pair a new key with the old certificate, and `web` would
refuse to start on its next restart:

```bash
mkdir -m 700 ~/unidash-csr && cd ~/unidash-csr
openssl req -new -newkey rsa:2048 -nodes \
  -keyout unidash.key -out unidash-crimsoni.csr \
  -subj "/CN=unidash.crimsoni.com" -addext "subjectAltName=DNS:unidash.crimsoni.com"
chmod 600 unidash.key
```

Submit `unidash-crimsoni.csr` against the `WebServer` template - through the
CA's web enrolment page if it has one, or by sending the file to the AD team
to submit for you. Submission needs a domain controller to be reachable, so be
on the office network or VPN: off-network the `cipl.com` wildcard answers every
hostname with a parking page, so a submission appears to succeed and means
nothing. If the template auto-issues you get the certificate immediately and
there is nothing to approve. Otherwise you get a **RequestId**, and that number
is the thing that needs approving.

### Step 2, approve. The AD team does this.

Approval requires the *Issue and Manage Certificates* permission on the CA, which is a
Certificate Manager role, not domain admin and not something a normal account has.
Send them the RequestId.

Through the GUI, on the CA server or any machine with the Remote Server Administration
Tools installed:

1. Run `certsrv.msc` and connect to `cipl-CIPL-TANGO-CA`.
2. Open the **Pending Requests** node.
3. Find the row whose Request ID matches.
4. Right-click it, then **All Tasks**, then **Issue**.

The equivalent from a command line on the CA:

```
certutil -resubmit <RequestId>
```

Denying it instead is `certutil -deny <RequestId>`. A denied request cannot be revived;
you submit a fresh one.

### Step 3, retrieve and install. You do this.

Ask for the issued certificate and the CA chain (a `.cer` and a `.p7b`), copy
both to `~/unidash-csr` on the Docker host, and build the file nginx needs -
the leaf first, then the issuing CA, in one file. Then put it and the key from
step 1 into the stack together, from a copy of the repository:

```bash
cd ~/unidash-csr
openssl x509 -in unidash-crimsoni.cer -out leaf.pem            # add -inform DER if it is binary
openssl pkcs7 -print_certs -in unidash-crimsoni-chain.p7b -out chain.pem
cat leaf.pem chain.pem > unidash.crt
cd <the repository>
docker compose run --rm -T settings put web/tls/unidash.crt < ~/unidash-csr/unidash.crt
docker compose run --rm -T settings put web/tls/unidash.key < ~/unidash-csr/unidash.key
docker compose restart web
```

Once `docker compose logs web | grep unidash-tls` says it is serving the new
certificate, delete `~/unidash-csr`: the volume holds the key now, and a
second copy on disk is one more thing to lose track of. (Back up the
`settings` volume instead - OPERATIONS.md, "The settings volume".)

Serving the leaf alone is the classic mistake here. It works in a browser that has
already cached the intermediate and fails everywhere else, which makes it look
intermittent.

### If submission is refused

`Denied by Policy Module` on submit means the account has no enrol rights on the
`WebServer` template. That is a template permission in AD, and the same team that
approves requests grants it.

## Remaining work regardless of which CA signs

Publish an internal DNS A record for `unidash.crimsoni.com` pointing at the Docker
host's address. Every VLAN that already routes to that host will then reach it by
name, because 443 is permitted.

Do not create a `crimsoni.com` zone on the internal DNS servers to do this. That
shadows the whole public domain internally and breaks mail and every other
`crimsoni.com` service for staff. Create a single-record zone named exactly
`unidash.crimsoni.com`, which shadows only this one name.

## Verifying afterwards

```bash
openssl s_client -connect unidash.crimsoni.com:443 \
  -servername unidash.crimsoni.com </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -issuer -dates -ext subjectAltName
```

The issuer must not be the certificate itself (the self-signed fallback has
`CN=unidash.crimsoni.com` as both subject and issuer), and the SAN list must
contain `unidash.crimsoni.com`. Then load the dashboard on a phone on the guest
network. A phone trusts no internal CA, so if the padlock is clean there, it is
clean everywhere.
