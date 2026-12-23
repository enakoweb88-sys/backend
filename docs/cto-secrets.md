# CTO Secrets

Open **Secrets** in the ENAKO OS main sidebar at `/app/secrets`. Only an active CTO session can request access. The separate engineering vault at `/app/passwords-and-keys` has its own permissions and does not share groups or unlock tokens.

## Release

1. Apply Prisma migration `20261223000100_cto_secrets` using the release database identity. Verify row-level security on `cto_secret_access` and `cto_secret_groups`.
2. Confirm the backend has a dedicated `CTO_SECRETS_ENCRYPTION_KEY` (32 random bytes encoded as 64 hexadecimal characters). Keep a protected backup. Replacing it without migrating the ciphertext makes Secrets unreadable. Never put this key in the frontend.
3. Verify outbound email delivery and the CTO account's login email. The shared vault owner address is not used here.
4. Release the backend, then the OS frontend. Preserve the existing `x-vault-token` header in the authenticated proxy. Keep request bodies, this header and OTP responses out of logs.
5. Verify with a non-sensitive test entry. Check that a CEO account cannot open the page or call the API.

## Use

Request a code and enter it in the same session. Each code lasts five minutes with five attempts. A new request is allowed after one minute and replaces prior access for that account. A successful verification unlocks Secrets for five minutes. Save changes before the timer ends. **Lock now** clears the editor and revokes that session's unlock.

Create a group such as **Render production**. Use a non-sensitive group label because the database stores group names in plain text. Add one credential per key. A group supports up to 100 entries. Use the exact variable name consumed by the application, such as `DATABASE_URL`. Provide the credential type, single-line value, purpose and provider instructions. **Save changes** writes the entire group. Removing an entry takes effect on save. Deleting a group takes effect immediately upon confirmation.

The server encrypts entries with AES-256-GCM using an account-specific derived key and the group ID as authenticated data. Each CTO account sees only its own groups. Preserve the account ID and encryption key for recovery. Audit records contain action names and identifiers. This editor records instructions and does not make changes to external services.
