# App with Flutter

Bloodbase answers the same APIs that Supabase's Flutter client library calls, so a Flutter app can talk to your own server with the same `url` and publishable key. This page shows the smallest initialisation, sign-in and query, plus the redirect settings mobile sign-in needs.

## Set up the client

Add the client package to `pubspec.yaml`:

```yaml [pubspec.yaml] skip part of a Flutter project
dependencies:
  supabase_flutter: ^2.0.0
```

Initialise it once before `runApp`, using the address of your server and the value of `SUPABASE_PUBLISHABLE_KEY` from `.env`:

```dart [main.dart] skip Dart is not run by node tests/guides.mjs
import 'package:supabase_flutter/supabase_flutter.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await Supabase.initialize(
    url: 'http://localhost:8000',
    anonKey: 'sb_publishable_...',
  );
  runApp(const MyApp());
}
```

The parameter is still named `anonKey` in the client library; the value is your `sb_publishable_…` key. `Supabase.instance.client` is then available anywhere in the app.

## Sign in and read rows

This signs in the user from [Quick start](/guides/quickstart) and reads their notes:

```dart [notes.dart] skip Dart is not run by node tests/guides.mjs
import 'package:supabase_flutter/supabase_flutter.dart';

final client = Supabase.instance.client;

Future<void> loadNotes() async {
  await client.auth.signInWithPassword(
    email: 'ann@example.com',
    password: 'correct horse 1',
  );
  final rows = await client.from('notes').select('id, body');
  print(rows);
}
```

Row security applies to the signed-in user, so the same call returns different rows for different accounts. Keep `SUPABASE_SECRET_KEY` out of the app bundle: it bypasses every policy.

## Redirects for mail links and OAuth

On a phone or desktop app, magic links and OAuth callbacks come back through a custom scheme. Add that scheme to `SITE_URL` or `ADDITIONAL_REDIRECT_URLS` in `.env` and register the same scheme in the Android and iOS projects: [Supabase's guide to deep links](https://supabase.com/docs/guides/auth/native-mobile-deep-linking) shows the files, and they are the same here. Set `SUPABASE_PUBLIC_URL` to the address where devices can reach Bloodbase; `localhost` on a phone is the phone itself.

```sh [redirects.sh] skip settings for your own server
SUPABASE_PUBLIC_URL=https://api.example.com
ADDITIONAL_REDIRECT_URLS=com.mycompany.myapp://**,https://app.mycompany.example/**
```

::: tip What was checked
The guide test runner executes only JavaScript examples (`@supabase/supabase-js`) against the server. These Dart examples use the same client API and endpoints, but are not run here.
:::

## Different from Supabase

- The publishable key is an opaque `sb_publishable_…` string; the client's `anonKey` parameter takes it.
- Without `SMTP_HOST`, new accounts do not confirm their mail address.
- OAuth flows are protected by PKCE rather than a `state` cookie; RS256 token signing is missing; SAML SSO works with unsigned AuthnRequests and no encrypted assertions.
- With the `.env` from `bloodbase init`, one REST request returns at most 1000 rows, as on hosted Supabase (`PGRST_DB_MAX_ROWS`).

## More

- Supabase's docs: [Flutter quick start](https://supabase.com/docs/guides/getting-started/quickstarts/flutter), [Dart client reference](https://supabase.com/docs/reference/dart/introduction), [Native mobile deep linking](https://supabase.com/docs/guides/auth/native-mobile-deep-linking), [Redirect URLs](https://supabase.com/docs/guides/auth/redirect-urls).
- Our reference: [Auth](/guides/auth), [Row security](/guides/row-security), [Settings](/settings), [Production](/guides/production), [Compatibility in detail](/compat).
