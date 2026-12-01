import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { MAX_JSON_BODY } from "./validate";

// Shared plumbing for /api/card-images/*: the signed-in user's session
// client (anon key + RLS, never the service role) and a small JSON body.
// A request body over 4 KB is refused before it is read, so an image can
// never arrive here — photos go browser → signed Storage URL directly.

export type Ctx = { db: SupabaseClient; userId: string; body: unknown };

export const json = (status: number, body: unknown) => Response.json(body, { status });

export function cardImagesRoute(handler: (ctx: Ctx) => Promise<Response>) {
  return async (req: Request): Promise<Response> => {
    const type = req.headers.get("content-type") ?? "";
    if (!type.toLowerCase().startsWith("application/json")) return json(415, { error: "Send JSON (application/json)." });
    const declared = Number(req.headers.get("content-length") ?? 0);
    if (declared > MAX_JSON_BODY) return json(413, { error: "Body too large; upload the file to the signed URL instead." });
    const text = await req.text();
    if (text.length > MAX_JSON_BODY) return json(413, { error: "Body too large; upload the file to the signed URL instead." });
    let body: unknown;
    try { body = JSON.parse(text); } catch { return json(400, { error: "Invalid JSON." }); }

    const db = await createClient();
    const { data: { user } } = await db.auth.getUser();
    if (!user) return json(401, { error: "Not signed in." });
    try {
      return await handler({ db, userId: user.id, body });
    } catch (e) {
      console.error("card-images route failed", e instanceof Error ? e.message : e);
      return json(500, { error: "Something went wrong saving the photo. Try again." });
    }
  };
}
