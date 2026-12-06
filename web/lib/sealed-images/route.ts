import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { MAX_JSON_BODY } from "./validate";

// Shared plumbing for /api/sealed-images/*: the signed-in user's session
// client (anon key + RLS, never the service role) and a small JSON body.
// A body over 4 KB is refused before it is parsed, so an image can never
// arrive here — photos go browser → signed Storage URL directly.
// Same shape as PR #55's lib/card-images/route.ts (unify after #55 merges).

export type Ctx = { db: SupabaseClient; userId: string; body: unknown };

export const json = (status: number, body: unknown) => Response.json(body, { status });

const TOO_BIG = { error: "Body too large; upload the file to the signed URL instead." };

export function sealedImagesRoute(handler: (ctx: Ctx) => Promise<Response>) {
  return async (req: Request): Promise<Response> => {
    const type = req.headers.get("content-type") ?? "";
    if (!type.toLowerCase().startsWith("application/json")) return json(415, { error: "Send JSON (application/json)." });
    const declared = Number(req.headers.get("content-length") ?? 0);
    if (declared > MAX_JSON_BODY) return json(413, TOO_BIG);
    const text = await req.text();
    if (text.length > MAX_JSON_BODY) return json(413, TOO_BIG);
    let body: unknown;
    try {
      body = text.trim() === "" ? {} : JSON.parse(text);
    } catch {
      return json(400, { error: "Invalid JSON." });
    }

    const db = await createClient();
    const {
      data: { user },
    } = await db.auth.getUser();
    if (!user) return json(401, { error: "Not signed in." });
    try {
      return await handler({ db, userId: user.id, body });
    } catch (e) {
      console.error("sealed-images route failed", e instanceof Error ? e.message : e);
      return json(500, { error: "Something went wrong saving the photo. Try again." });
    }
  };
}

/** The Sealed tab lives on /inventory. */
export function revalidateSealed() {
  revalidatePath("/inventory");
}
