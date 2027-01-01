Deno.serve((req: Request) => {
  const url = new URL(req.url);
  return Response.json({
    message: "Hello from Edge Functions!",
    path: url.pathname,
    query: url.search,
    method: req.method,
    envUrl: typeof Deno.env.get("SUPABASE_URL") === "string",
    envAnon: typeof Deno.env.get("SUPABASE_ANON_KEY") === "string",
    envService: typeof Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") === "string",
    envDb: /^postgresql:\/\//.test(Deno.env.get("SUPABASE_DB_URL") ?? ""),
    ownerSecret: Deno.env.get("MY_TEST_SECRET") === "owner-secret",
  }, { headers: { "x-function": "hello" } });
});
