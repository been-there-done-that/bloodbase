Deno.serve(async (req: Request) => {
  const url = new URL(req.url);
  const text = await req.text();
  let json: unknown = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return Response.json({
    method: req.method,
    pathname: url.pathname,
    search: url.search,
    headers: Object.fromEntries(req.headers),
    text,
    json,
  }, { headers: { "x-function": "echo" } });
});
