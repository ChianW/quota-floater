# Wizards

c31-wizard is only for steps a human must do (browser login, copy a token). Agents must do everything they can themselves.

The only wizard in this repo is the **Kimi website session** (month pool).

## Why a wizard exists

Kimi's **month** pool is `POST GetSubscriptionStats` on www.kimi.com (`/apiv2`). It requires the website session.

kimi-code OAuth cannot read that pool. Token Monitor Settings is not a setup path.

## How the website session works (2027-01-01)

www.kimi.com no longer relies on the `kimi-auth` cookie. The web app keeps two JWTs in the page's **localStorage**
(F12 → Application → Local Storage → `https://www.kimi.com`):

| key | lifetime | stored in `secrets.json` as |
| --- | --- | --- |
| `access_token` (`typ: access`) | **15 minutes** | `kimi-auth` |
| `refresh_token` (`typ: refresh`) | **90 days**, rotates on every use | `kimi-refresh` |

`collect.js` calls `ensureKimiWebAuth()` (`kimi-web-auth.js`): when the access token has < 2 min left it
POSTs `{"refresh_token"}` to `https://auth.kimi.com/api/account.gateway.v1.AuthService/RefreshToken`
(the `x-msh-device-id` / `x-msh-session-id` / `x-traffic-id` headers come from the refresh token's own claims),
writes both rotated tokens back to `secrets.json` (BOM-less, tmp + rename, under `secrets.json.refresh-lock` so
two collects never rotate at once) and then reads the month pool. A pasted access token alone therefore only
works for 15 minutes — **capture the refresh token**.

Agent-first order (no wizard):

1. `secrets.json` → `{ "kimi-refresh": "...", "kimi-auth": "..." }` (gitignored, no BOM). Pipe a refresh token
   into `node kimi-auth-wizard-io.js write` via **stdin** (it exchanges it, probes `GetSubscriptionStats`, writes both).
2. User env `KIMI_AUTH_TOKEN`
3. Local Kimi desktop / Chrome / Edge cookies (`kimi-web-auth.py`) — legacy; the cookie is stale on kimi.com now.

Agent path when the user is logged into www.kimi.com in Chrome and the browser bridge is connected: read
`localStorage.getItem('refresh_token')` inside the page and pipe it straight into `write` via stdin — never
print it, never pass it as a command-line argument, never paste it into chat. Without a bridge, an elevated
one-shot VSS shadow copy of `Default/Network/Cookies` does **not** help any more (the cookie is the stale token);
only localStorage has the live pair.

If those miss, the human runs the wizard. Agents must **not** run the interactive wizard (it opens a browser and blocks on paste).

## Run (Windows)

Git Bash full path (bare `bash` may be WSL):

```
& "C:\Program Files\Git\bin\bash.exe" "C:\Users\wangq\Desktop\quota-floater\kimi-auth-wizard.sh"
```

## Stages (4)

1. Open https://www.kimi.com — human confirms a website login (not kimi-code).
2. F12 → Application → Local Storage → `https://www.kimi.com` → row **refresh_token** → copy **Value** only. Hidden paste. Writes `secrets.json`. If `kimi-auth-wizard-io.js status` already reports `"ok":true`, paste is skipped.
3. Machine verify: `GetSubscriptionStats` must be HTTP 200 and parse a billing window.
4. Restart the floater (WMI `Name='pythonw.exe'` + command-line match) and run `collect.js`. Month window must appear.

WMI always uses a `Name` filter. Do not enumerate every process.

## Files

| File | Role |
| --- | --- |
| `kimi-auth-wizard.sh` | c31-wizard stages (library above `STAGES` is untouched) |
| `kimi-auth-wizard-io.js` | `status` / `write` / `verify` / `restart` / `collect` — never prints the token; `write` accepts the access **or** refresh token; `status` / `verify` renew first |
| `kimi-web-auth.js` | `ensureKimiWebAuth()` — secrets (auto-refresh) → env → cookies; `refreshKimiWebAuth()` |
| `secrets.json` | gitignored. `{ "kimi-auth": "<access>", "kimi-refresh": "<refresh>" }`. Never packed by `scripts/pack-release.js`. |

Do not paste either token into chat.
