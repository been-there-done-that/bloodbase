# Web3 sign-in

People sign in with a Solana or Ethereum wallet instead of a password. Both are off until you turn them on:

```bash
GOTRUE_EXTERNAL_WEB3_SOLANA_ENABLED=true
GOTRUE_EXTERNAL_WEB3_ETHEREUM_ENABLED=true
```

Your app uses `supabase-js` as before. It asks the wallet for a signature and sends it in:

```js
const { data, error } = await supabase.auth.signInWithWeb3({
  chain: 'ethereum', // or 'solana'
  statement: 'I accept the terms of service',
})
```

The address of your app must be `SITE_URL` or match `ADDITIONAL_REDIRECT_URLS`. That is what stops another website from
collecting a signature and using it here.

## What is checked

1. The signature, over the exact bytes received, before anything in the message is believed.
2. The address in the message is the wallet that signed.
3. The address of the site (`URI`) is allowed, uses HTTPS (except for `localhost` and `SITE_URL`), and is the same site the wallet
   showed to the user in the first line.
4. `Issued At` is at most 10 minutes away from now, and `Expiration Time` and `Not Before` are respected.
5. The same rules as for every other sign-in: `disable_signup`, banned users, auth hooks, CAPTCHA, and
   `GOTRUE_RATE_LIMIT_WEB3` (30 per address in 5 minutes).

## The user

A wallet is a user of its own and is never linked to an existing account. The identity has the provider `web3` and the id
`web3:<chain>:<address>`. `user_metadata.custom_claims` holds `address`, `chain`, `domain`, `network` and `statement`. Other
fields in `user_metadata` stay as they are at the next sign-in.

Without a library, send `POST /auth/v1/token?grant_type=web3` with `chain`, `message` and `signature`: for Ethereum `0x` and
130 hex digits, for Solana the 64 bytes in base64 or base64url.

## Differences from Supabase

- A signed message can be used again while it is fresh (10 minutes), here and there. Send it over HTTPS only.
- Ethereum addresses are stored in lower case, so one wallet is always one user. Supabase makes two users when the same address
  comes in two spellings. Users you bring along with a mixed-case address are found.
- An expired Ethereum message is refused. Supabase's server accepts it (v2.200.0).
- A message with the same field twice is refused.
- Wildcards in the host of `ADDITIONAL_REDIRECT_URLS` (`https://*.example.com`) do not work yet.

Tested with `supabase-js` and signatures made the way wallets make them, **not with a real wallet extension**.

Supabase's guide: [Sign in with Web3](https://supabase.com/docs/guides/auth/auth-web3). The message formats:
[EIP-4361](https://eips.ethereum.org/EIPS/eip-4361), [EIP-191](https://eips.ethereum.org/EIPS/eip-191).
