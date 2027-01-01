Deno.serve(async () => {
  const base = Deno.env.get("SUPABASE_URL")!;
  const key = Deno.env.get("SUPABASE_ANON_KEY")!;
  const res = await fetch(`${base}/rest/v1/authors?select=id,name&limit=1`, {
    headers: { apikey: key, authorization: `Bearer ${key}` },
  });
  const text = await res.text();
  let data: unknown = null;
  try { data = JSON.parse(text); } catch { data = null; }
  return Response.json({ status: res.status, ok: res.ok, data, hasKey: !!key });
});
