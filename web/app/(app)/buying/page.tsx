import { createClient } from "@/lib/supabase/server";
import GuideLink from "@/components/GuideLink";
import AddCardModal from "@/components/AddCardModal";
import CollapsibleSection from "@/components/CollapsibleSection";
import BuyingTargetCard from "@/components/BuyingTargetCard";
import BuyingTable, { type BuyingRow } from "@/components/buying/BuyingTable";
import { fetchCompsForTargets, groupCompsByTarget } from "@/lib/buying/comp-history";

export const dynamic = "force-dynamic";

type Target = {
  id: number;
  title: string;
  purpose: string;
  set_name: string | null;
  card_number: string | null;
  search_url: string | null;
  priority: number | null;
  latest_comp: string | number | null;
  comp_age_days: number | null;
  is_stale: boolean;
  max_all_in: string | number | null;
  is_manual: boolean;
  image_path: string | null;
  notes: string | null;
};

// Saved search wins when one is set; otherwise search eBay for the title.
function ebaySearchUrl(title: string) {
  return `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(title)}`;
}

// Same title search with eBay's Sold Items filter (sold + completed).
function ebaySoldUrl(title: string) {
  return `${ebaySearchUrl(title)}&LH_Sold=1&LH_Complete=1`;
}

// 130point shows real Best Offer accepted prices. Its search is a form behind
// a bot check, so this opens the page only — use Copy on the title and paste.
const POINT130_URL = "https://130point.com/sales/";

function safeUrl(u: string | null) {
  return u && /^https?:\/\//i.test(u) ? u : null;
}

function purposeLabel(purpose: string) {
  return purpose === "pc" ? "PC" : purpose === "flip" ? "Investing" : purpose;
}

export default async function BuyingPage() {
  const supabase = await createClient();

  const { data: targets, error } = await supabase
    .from("buying_targets")
    .select(
      "id, title, purpose, set_name, card_number, search_url, priority, latest_comp, comp_age_days, is_stale, max_all_in, is_manual, image_path, notes",
    )
    .order("priority", { ascending: true, nullsFirst: false })
    .order("title");

  // Private bucket: signed URLs under the owner's own session, one hour.
  const paths = ((targets ?? []) as Target[])
    .map((t) => t.image_path)
    .filter((p): p is string => !!p);
  const imageUrls = new Map<string, string>();
  if (paths.length > 0) {
    const { data: signed } = await supabase.storage
      .from("card-images")
      .createSignedUrls(paths, 3600);
    for (const s of signed ?? []) {
      if (s.path && s.signedUrl) imageUrls.set(s.path, s.signedUrl);
    }
  }

  // Comp history for the trend column / drawers, under the owner's session
  // (RLS). Never throws; on error every row just renders an empty history.
  const targetRows = (targets ?? []) as Target[];
  const { comps, error: compsError } =
    targetRows.length > 0
      ? await fetchCompsForTargets(
          supabase,
          targetRows.map((t) => t.id),
        )
      : { comps: [], error: null };
  const compsByTarget = groupCompsByTarget(comps);

  // Everything the client rows need, resolved here so props stay plain data.
  function toRow(t: Target): BuyingRow {
    return {
      id: t.id,
      title: t.title,
      img: t.image_path ? imageUrls.get(t.image_path) : undefined,
      latestComp: t.latest_comp == null ? null : Number(t.latest_comp),
      compAgeDays: t.comp_age_days,
      isStale: t.is_stale,
      maxAllIn: t.max_all_in == null ? null : Number(t.max_all_in),
      isManual: t.is_manual,
      notes: t.notes,
      soldUrl: ebaySoldUrl(t.title),
      searchUrl: safeUrl(t.search_url) ?? ebaySearchUrl(t.title),
      pointUrl: POINT130_URL,
      comps: compsByTarget.get(t.id) ?? [],
    };
  }

  // One table per purpose — pc and flip/"Investing" — not one per set. Each
  // set used to get its own bordered sub-table; that's what "separate
  // sections for each card's type" meant to fix.
  const grouped = new Map<string, BuyingRow[]>();
  for (const t of targetRows) {
    grouped.set(t.purpose, [...(grouped.get(t.purpose) ?? []), toRow(t)]);
  }
  // Both sections always render, even with zero rows — otherwise collapsing
  // the only section that currently has cards leaves nothing on the page.
  const purposes = [...new Set(["pc", "flip", ...grouped.keys()])].sort((a, b) =>
    a === "pc" ? -1 : b === "pc" ? 1 : a.localeCompare(b),
  );

  return (
    <main className="pg">
      <header className="pg-head">
        <div>
          <h1 className="pg-h1">Buying list</h1>
          <p className="pg-lead">
            Targets are all-in — price plus shipping plus sales tax.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <GuideLink guide="calendar" />
          <AddCardModal />
        </div>
      </header>

      {error && (
        <p className="ban err" role="alert">
          <span>
            <b>Couldn&rsquo;t load the buying list.</b> {error.message}
          </span>
        </p>
      )}

      {compsError && !error && (
        <p className="text-[11.5px] text-ink-muted" role="status">
          Comp history unavailable right now — trends and drawers are empty.
        </p>
      )}

      {(targets ?? []).length === 0 && !error && (
        <p className="board bd text-sm text-ink-muted">
          Nothing on the buying list yet. Tell Claude what you&rsquo;re hunting
          for and it will add it.
        </p>
      )}

      {purposes.map((purpose) => {
        const rows = grouped.get(purpose) ?? [];
        return (
          <CollapsibleSection key={purpose} title={purposeLabel(purpose)} count={rows.length}>
            {rows.length === 0 ? (
              <p className="board bd text-sm text-ink-muted">Nothing here yet.</p>
            ) : (
            <>
            {/* Below 700px: image + title only, rest behind "See more" — a
                five-column table is unreadable at phone width, and at a show
                the only question is "is this the card I'm hunting". */}
            {/* grid-cols-1 = minmax(0, 1fr): an implicit `auto` track
                grows to the nowrap title's max-content and pushed rows past
                the board at 390 (spec 17.3 #2). */}
            <div className="board bd grid min-w-0 grid-cols-1 gap-2.5 sm:hidden">
              {rows.map((t) => (
                <BuyingTargetCard key={t.id} {...t} />
              ))}
            </div>
            <div className="board bd-tight hidden overflow-x-auto sm:block">
              <BuyingTable rows={rows} />
            </div>
            </>
            )}
          </CollapsibleSection>
        );
      })}
    </main>
  );
}
