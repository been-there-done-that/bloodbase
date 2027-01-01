# Email templates

The six emails the auth service sends can be edited in the dashboard under **Authentication >
Email Templates**. Each one has a subject and an HTML body:

| Kind | Mail | Default subject |
|---|---|---|
| `confirmation` | Confirm sign up | Confirm your email |
| `invite` | Invite user | You are invited |
| `magic_link` | Magic link | Your sign-in link |
| `email_change` | Change email address | Confirm your new email |
| `recovery` | Reset password | Reset your password |
| `reauthentication` | Reauthentication | Confirm it is you |

Without a saved template the subjects and bodies are the built-in plain-text mails, unchanged.
A saved template is used by every server that shares the database, without a restart. If a saved
template is invalid, the mail falls back to the built-in text and one log entry
(`mail_template_stored_invalid`) is written instead of failing the request.

## Placeholders

Templates use `{{ .Name }}`; spaces inside the braces may vary. The available values are:

- `{{ .ConfirmationURL }}` — the link that signs the user in or confirms the action
- `{{ .Token }}` — the one-time code
- `{{ .TokenHash }}` — the hashed token, for `verify?token_hash=...&type=...` links
- `{{ .SiteURL }}` — `SITE_URL`
- `{{ .Email }}` — the user's address (the current address for an email change)
- `{{ .NewEmail }}` — the new address in `email_change`
- `{{ .RedirectTo }}` — the allowed redirect target
- `{{ .Data.<key> }}` — a field from the user's metadata; nested objects use dots, such as
  `{{ .Data.profile.name }}`

Conditionals work with plain truth (missing, null, false, `0`, empty strings, empty arrays and
empty objects are false; other values are true):

```html
{{ if .Data.profile.name }}Hello {{ .Data.profile.name }}{{ else }}Hello{{ end }}
```

Any other `{{ ... }}` action is refused when saving, with the line number. Subjects are limited
to 255 characters and bodies to 256 KB.

Every value is HTML-escaped in the body. The confirmation link keeps its URL-encoded redirect
target as before. In the subject, values are plain text with line breaks and control characters
removed, so user metadata cannot add headers. Braces inside metadata values are not expanded
again.

## Environment settings

Saved templates win over the environment. The environment settings are read when a template is
first needed and cached for ten minutes:

- `GOTRUE_MAILER_SUBJECTS_CONFIRMATION`, `_INVITE`, `_MAGIC_LINK`, `_EMAIL_CHANGE`, `_RECOVERY`,
  `_REAUTHENTICATION`
- `GOTRUE_MAILER_TEMPLATES_CONFIRMATION` and the same five suffixes

A template setting is either an `http://` / `https://` address or an absolute file path. If it
cannot be read or is invalid, the built-in text is used and one log entry
(`mail_template_env_unreadable` or `mail_template_env_invalid`) is written.

## Dashboard

Open **Authentication > Email Templates**, choose a mail, edit its subject and body and save.
The page lists the placeholders for the chosen mail, warns when a template has none of
`ConfirmationURL`, `Token` or `TokenHash`, and shows a preview with example values. The preview
runs in an iframe with `sandbox=""` and a `default-src 'none'` content security policy, so scripts
cannot run and nothing is loaded from outside.

**Reset to default** removes the saved row for that mail. **Send a test** sends the current
template to one address, at most five times a minute, and only when SMTP is configured; without
SMTP the page says so and the send is refused. Only a signed-in dashboard session can read or
write templates through `/api/mail-templates`.

## When something goes wrong

A template never stops a mail: when it cannot be read or filled in, the built-in text is sent and the request log gets one entry. A template saved in the dashboard is used by every server within about 5 seconds. One kept at an address or in a file is read again after 10 minutes; if that fails, the last good copy stays in use and the next attempt follows after 30 seconds. A finished mail may be at most 1 MB.
