import Link from "next/link";
import { SEALED_HREF } from "@/lib/sealedView";

// CARDS | SEALED segmented control under the /inventory title (Daisy's
// sealed spec §1). Links, because the view lives in the URL (?view=sealed);
// Cards is the default. Counts are on-hand units (held + listed); a count
// that could not be read is left off rather than shown as 0.
export default function InventoryTabs({
  view,
  cards,
  sealed,
}: {
  view: "cards" | "sealed";
  cards: number | null;
  sealed: number | null;
}) {
  const tab = (key: "cards" | "sealed", href: string, label: string, n: number | null) => (
    <Link
      href={href}
      className={view === key ? "on" : undefined}
      aria-current={view === key ? "page" : undefined}
      aria-label={n == null ? label : `${label}, ${n} on hand`}
    >
      {label}
      {n != null && <span className="it-n">{n}</span>}
    </Link>
  );
  return (
    <nav className="it" aria-label="Inventory type">
      {tab("cards", "/inventory", "Cards", cards)}
      {tab("sealed", SEALED_HREF, "Sealed", sealed)}
    </nav>
  );
}
