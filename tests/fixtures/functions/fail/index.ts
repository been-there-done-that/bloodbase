Deno.serve(() => {
  throw new Error("boom from the function");
});
