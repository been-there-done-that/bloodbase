// Small main worker for Bloodbase's optional Supabase edge-runtime container.
// It picks the owner's function folder by its URL name, starts a user worker with limits,
// and forwards the request unchanged. It never reads per-request configuration.

const FUNCTIONS_ROOT = Deno.env.get("FUNCTIONS_ROOT") ?? "/home/deno/functions";
const NAME = /^[A-Za-z0-9_-]{1,128}$/;
const MEMORY_LIMIT_MB = positiveNumber(Deno.env.get("FUNCTIONS_WORKER_MEMORY_MB"), 256);
const WORKER_TIMEOUT_MS = positiveNumber(Deno.env.get("FUNCTIONS_WORKER_TIMEOUT_MS"), 400_000);

function positiveNumber(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function failure(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ code, message }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "sb-error-code": code,
    },
  });
}

function functionName(req: Request): string | null {
  let pathname: string;
  try {
    pathname = new URL(req.url).pathname;
  } catch {
    return null;
  }
  const first = pathname.startsWith("/") ? pathname.slice(1).split("/", 1)[0] : "";
  return NAME.test(first) ? first : null;
}

Deno.serve(async (req: Request): Promise<Response> => {
  const name = functionName(req);
  if (!name) return failure(404, "NOT_FOUND", "Requested function was not found");

  const servicePath = `${FUNCTIONS_ROOT}/${name}`;
  try {
    const info = await Deno.stat(servicePath);
    if (!info.isDirectory) return failure(404, "NOT_FOUND", "Requested function was not found");
  } catch {
    return failure(404, "NOT_FOUND", "Requested function was not found");
  }

  let worker;
  try {
    const envVars: [string, string][] = Object.entries(Deno.env.toObject());
    worker = await EdgeRuntime.userWorkers.create({
      servicePath,
      memoryLimitMb: MEMORY_LIMIT_MB,
      workerTimeoutMs: WORKER_TIMEOUT_MS,
      envVars,
    });
  } catch (err) {
    console.error(`function ${name} failed to start:`, err);
    return failure(503, "BOOT_ERROR", "Failed to start function worker");
  }

  try {
    return await worker.fetch(req);
  } catch (err) {
    console.error(`function ${name} failed:`, err);
    return failure(500, "EDGE_FUNCTION_ERROR", "Function execution failed");
  }
});
