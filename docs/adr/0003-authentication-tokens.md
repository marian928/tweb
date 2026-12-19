# ADR 0003 — Authentication with opaque bearer tokens stored server-side

* Status: accepted (implemented in M2)

## Problem

The platform needs real server-side authentication and authorization for two roles (general specification §3.1), with immediate effect when a user is disabled, a role changes or a session is ended.

## Options considered

| Option | Assessment |
| --- | --- |
| Cookie session (`express-session`) | Works, but adds CSRF protection requirements and a session store. |
| JWT access tokens | Stateless, but revocation and role changes take effect only at expiry unless a deny-list is added, which is server-side state again. |
| **Opaque random bearer token, hash stored in the database** | One indexed lookup per request; revocation and role/enable changes take effect on the next request; no CSRF surface because browsers do not attach the header automatically. |

## Decision

Opaque 32-byte tokens (base64url, 43 chars) in `Authorization: Bearer`. The database stores only `SHA-256(token)`, an expiry (1 h) and `revokedAt`. Every request reloads the user, so `enabled` and `role` are current. Passwords use scrypt with per-hash parameters. Login errors are uniform for unknown users and wrong passwords.

## Verification

`tests/integration/auth.test.js`: valid/missing/malformed/cookie-only credentials, logout revoking only the presented token, disabled user, exact expiry, admin-only endpoints, no secrets in responses.

## Limitations

There is no refresh token: the user logs in again after 1 h. Login has no rate limiting yet (planned for M3). The SPA keeps the token in memory, so a page reload requires logging in again. That is deliberate, to avoid persistent storage that XSS could read.
