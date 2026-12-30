# Single sign-on (company identity provider)

Staff can sign in with the company's own identity provider: **Access → Single sign-on**.
Talo uses **OpenID Connect** (OIDC), which Microsoft Entra ID (Azure AD), Okta, OneLogin,
JumpCloud, Auth0, Google Workspace, Keycloak and most others offer next to SAML.

**Why not SAML.** SAML answers are XML documents with XML signatures. Checking those by
hand is a well-known source of sign-in bypasses (signature wrapping, comment tricks),
and Workers has no small, audited XML-signature library. OIDC gives the same result with
one signed token (JWT) checked against the provider's published keys. If a company can
only do SAML, ask its IT team for an OIDC app: every provider above has one.

## Who can set it up

Only an **owner** (Hevo's main manager on Hevo's Talo; a company's first manager on its
workspace). A provider decides who can sign in as anyone in its email domains, so this is
not a manager setting.

## Steps

1. In the provider, create a **web app** (OIDC, authorization code flow) with this
   redirect address (Access → Single sign-on shows it):
   `https://<your Talo host>/api/admin/auth/sso/callback`.
   - **Entra ID:** App registrations → New registration → Web → the redirect address.
     Certificates & secrets → New client secret. The issuer is
     `https://login.microsoftonline.com/<tenant id>/v2.0`. Token configuration → add the
     optional claim `email` (otherwise Talo uses the sign-in name, if it is an address).
   - **Okta:** Applications → Create App Integration → OIDC → Web Application. The issuer
     is `https://<your org>.okta.com` (or `.../oauth2/default`).
   - **Google Workspace:** use "Continue with Google" instead (already built).
2. In Talo: the button name (e.g. "Acme"), the issuer, the client id and secret, and the
   email domains the provider is the authority for (e.g. `acme.com`). **Check and save**
   reads the provider's discovery document and refuses an issuer that doesn't match.
3. Try it in a private window, then tell staff.

## How it behaves

- The sign-in page shows **Continue with <name>**. Signing in follows the same rules as an
  emailed code: an existing account with that email, or a domain the team lets join
  (Access → Sign-in). Invites are still accepted with a password, Google or a code.
- Only emails in the listed domains are accepted. Public email services (gmail.com,
  outlook.com and others) can't be listed.
- Talo checks the token's signature (RS256 or ES256, from the provider's keys), issuer,
  audience, expiry, nonce and PKCE. The provider's id isn't stored; the account is found
  by email.
- Like Google sign-in, it skips Talo's own two-step code: the company's provider runs its
  own (turn MFA on there).
- The client secret is stored encrypted (AES-GCM, a key derived from `SESSION_SECRET`).
- Turning it off (Access → Single sign-on → Turn off) leaves every account as it was.
