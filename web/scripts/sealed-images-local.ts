// Shared by scripts/sealed-images-seed.ts and scripts/sealed-images-verify.ts:
// a signed-in Supabase client for the LOCAL stack only.
//
// - Refuses unless NEXT_PUBLIC_SUPABASE_URL (web/.env.local) is 127.0.0.1 /
//   localhost. There is deliberately no flag to override that, and the
//   process environment is never read (a shell may export prod vars).
// - Signs in with the local login file (never printed): anon key + that
//   session, so RLS applies exactly as in the app. Never the service role.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const LOGIN_FILE = "/workspace/jho-collects-local/local-login.txt";
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function readEnv(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

function readLogin(): { email: string; password: string } {
  const text = readFileSync(LOGIN_FILE, "utf8");
  const get = (k: string) => text.match(new RegExp(`^${k}:\\s*(.+)$`, "m"))?.[1].trim();
  const email = get("Email");
  const password = get("Password");
  if (!email || !password) throw new Error(`no Email / Password lines in ${LOGIN_FILE}`);
  return { email, password };
}

export async function localSignedInClient(): Promise<{ client: SupabaseClient; userId: string; url: string }> {
  // .env.local ONLY. The process environment is ignored on purpose: a shell
  // can export the PROD Supabase vars, and they must never reach this script.
  const env = readEnv(join(process.cwd(), ".env.local"));
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anon) throw new Error("NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY missing (run from web/ with .env.local)");
  const host = new URL(url).hostname;
  if (!LOCAL_HOSTS.has(host)) throw new Error(`refusing to run: NEXT_PUBLIC_SUPABASE_URL host is ${host}, not 127.0.0.1/localhost`);

  const client = createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false } });
  const { email, password } = readLogin();
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error || !data.user) throw new Error(`local sign-in failed: ${error?.message ?? "no user"}`);
  return { client, userId: data.user.id, url };
}
