`http` is the package of Blood 0.0.28 (MIT, see `http/LICENSE`), without its tests, with one change: the query part of a
request target may hold `"<>\^{|}#`, backtick and a lone `%` unescaped (`query_bytes_ok` in `http.blood`, marked "Bloodbase:").
PostgREST accepts them and its documentation uses them. Drop this copy when the package gets a setting for it.

## Streaming bodies with a declared length (Bloodbase `w4/big-files`)

`Outcome.Pull` and `Outcome.Pipe` previously always framed bodies as chunked (HTTP/1.1) or
close-delimited (HTTP/1.0) and closed the connection. Bloodbase's storage downloads must keep
`Content-Length` (browsers show progress with it and the Amazon SDK checks it), so
`vendor/http/server/exchange.blood` gained, all internal and without public API changes:

- `exchange_declared_length` parses a valid `Content-Length` from a response head.
- `exchange_write_pull_head` now returns `(status, declared)` and, when a length is declared,
  writes `Content-Length: n` (still `Connection: close`) and leaves the body raw instead of
  chunked; `ActivePull.chunked` is false in that case. A missing/invalid length keeps the old
  chunked framing.
- `PipeAction.OpenedHead` does the same for `Outcome.Pipe` (`ActivePipe.chunked` is passed to
  `PipeOutput` so raw bytes are written and `finish` emits no chunk terminator).
- `EXCHANGE_PULL_MAX_QUEUE_BYTES` rose from 262,144 to 327,680 so one 256 KiB raw pull piece fits
  on top of `EXCHANGE_PULL_HIGH_WATER` (65,536) without overflowing the queue after a resume.
- `pump_exchange_pulls_with` stops pulling for a stream once it has pushed 65,536 bytes in one
  reactor turn (and sets `pending_work` to continue next turn), so a large download does not
  read 64 pieces per stream in a single turn while other requests, such as `/health`, wait on
  the reactor thread.

Everything else in the package is unchanged. Drop these edits when upstream supports a declared
length on pull and pipe outcomes.


## Changes made for Bloodbase (2026-01-01)

- `server/app_service.blood`, `server/exchange.blood`: `ExchangeHeadVerdict.Hijack` lets a service's
  `check_head` hand a request head, its already-buffered bytes and its socket to
  `Exchange.on_upgrade` without reading or framing the request body. Bloodbase uses it for the
  streaming functions upload and WebSocket proxy in `functions/manager.blood`. The default
  behaviour of `Proceed`, `ProceedNoContinue` and `Reply`, and of `on_upgrade` for declined
  detachments, is unchanged.

- `server/exchange.blood`: `Exchange.release_body` is a hook called after a buffered reply body of
  64 KiB or more has been written into `tx`; the default drops it. Bloodbase's gateway returns the
  allocation to the storage download buffer pool, so consecutive 1 MiB downloads reuse one buffer
  instead of leaving a freed 1 MiB chunk resident in each worker's allocator arena. The reply
  bytes and framing are unchanged.
